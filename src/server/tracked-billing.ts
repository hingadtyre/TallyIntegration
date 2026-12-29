import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  FlipkartBillingClient,
  FlipkartBillingError,
  type FlipkartBillingOrder,
} from '../adapters/flipkart-billing.js';
import { TallyClient, type TallySalesBill } from '../adapters/tally.js';
import {
  billingFulfilments,
  type BillingRule,
  type BillingFulfilment,
  type MarketplaceOrderLookup,
  type TrackedBillHistory,
} from '../shared/billing-contracts.js';
import { ConnectorUnavailableError } from '../shared/connector.js';
import { trackedSince, isBillEligible, type StockSyncCoverage } from '../shared/stock-coverage.js';
import {
  canMatchWithoutCourierReturn,
  isInspectedBillLink,
  saleDay,
  shipmentOrder,
  type BillingScope,
} from './billing-matcher.js';
import { sampleBills, sampleOrderDate } from './billing-sample.js';
import type { BillingSources } from './billing-service.js';
import {
  coverageIssue,
  hasAutomaticBillReceipt,
  mergeBillingObservations,
  mergeRetainedBillOrders,
  reconcileOrders,
  rulesForCheck,
  type CompanyBillEvidence,
  type StockAvailabilityService,
} from './stock-availability.js';
import { stockConfiguration, trackedBillCheckSignature } from './stock-configuration.js';
import type { ScheduledOrderReadBatch } from './scheduled-order-reads.js';
import type { Store } from './store.js';
import { InputError, requireText } from './validation.js';

type Check = NonNullable<TrackedBillHistory['check']>;
export { trackedBillCheckSignature } from './stock-configuration.js';
type Access = (
  id: string,
) => Promise<{ token: string | null; verify: () => void; revision?: number }>;
type GroupResult = {
  accountId: string;
  group: BillingFulfilment;
  error?: string;
  invoiceError?: string;
  replacementCheckIncomplete?: true;
  observed?: string[];
};
type GroupRead = GroupResult & {
  orders: FlipkartBillingOrder[];
  search?: { reader: object; orders: FlipkartBillingOrder[]; history: FlipkartBillingOrder[] };
};
type Session = {
  id: string;
  from: string;
  to: string;
  signature: string;
  results: GroupResult[];
  guards: Map<string, () => void>;
  revisions: Map<string, number>;
  expires: number;
};

export interface ExpandedBillEvidence {
  evidence: CompanyBillEvidence;
  check: Check;
  groupsByOrder: Map<string, Set<BillingFulfilment>>;
  stockOrders: Set<string>;
  stockCoverageFrom?: string;
  failedGroups: Map<string, Set<BillingFulfilment>>;
  observed: Set<string>;
  unreadableBills: Set<string>;
  uncheckedItems: Map<string, string>;
}

const changed = () =>
  new InputError('This order check changed or expired. Refresh tracked orders.', 409);

export const billingConnectorIssue =
  'The Tally connector was unavailable. Check the shop PC in Connections and retry when it reconnects.';

/** Billing observations are journalled separately from orders used to reserve inventory. */
export class TrackedBillingService {
  private readonly sessions = new Map<string, Session>();
  private readonly revisions = new Map<string, number>();
  private readonly scheduledReads = new WeakMap<
    ScheduledOrderReadBatch,
    Map<string, { revision: number; reads: GroupRead[] }>
  >();
  constructor(
    private readonly store: Store,
    private readonly sources: BillingSources = {
      tally: (endpoint) => new TallyClient(endpoint),
      orders: new FlipkartBillingClient(),
    },
    private readonly access: Access,
    private readonly availability?: StockAvailabilityService,
  ) {}

  invalidate(accountId: string, changedCompanyId?: string) {
    if (changedCompanyId) {
      const key = JSON.stringify([changedCompanyId, accountId]);
      this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    }
    for (const [key, session] of this.sessions)
      if (session.results.some((row) => row.accountId === accountId)) this.sessions.delete(key);
  }

  private requireSetup({ companyId, accountId }: BillingScope) {
    if (
      !this.store
        .readBilling()
        .rules.some((rule) => rule.companyId === companyId && rule.accountId === accountId)
    )
      throw new InputError('Confirm bill matching for this company and seller first.', 409);
  }

  async openReturns(scope: BillingScope) {
    this.requireSetup(scope);
    if (this.store.read().mode === 'demo')
      return { checkedAt: new Date().toISOString(), items: [] };
    const auth = await this.access(scope.accountId);
    const reader = this.sources.orders;
    const verify = () => {
      auth.verify();
      this.requireSetup(scope);
    };
    verify();
    if (!auth.token || !reader.readOpenReturns)
      throw new InputError('Verify access to this seller before checking returns.', 409);
    const result = await reader.readOpenReturns(auth.token).catch(() => {
      verify();
      throw new InputError('Could not check all customer and courier returns. Try again.', 502);
    });
    verify();
    return result;
  }

  async lookup(scope: BillingScope, input: Record<string, unknown>, pickup: boolean) {
    const { companyId, accountId } = scope;
    const orderId = requireText(input.orderId, 'Flipkart order ID').trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(orderId))
      throw new InputError('Enter one complete order ID.');
    const location = pickup ? requireText(input.locationId, 'Pickup location') : null;
    this.requireSetup(scope);
    const state = this.store.read();
    let lookup: MarketplaceOrderLookup;
    if (state.mode === 'demo') {
      const sample = sampleBills(
        scope,
        sampleOrderDate(scope, state.items, this.store.readStockCoverage(companyId)?.orders),
        '',
        new Date().toISOString(),
      );
      const items = billingFulfilments.flatMap((fulfilment) =>
        sample.byFulfilment[fulfilment]
          .filter((order) => order.orderId === orderId)
          .map(
            ({
              orderItemId,
              listingId,
              sku,
              quantity,
              orderDate,
              locationId,
              marketplaceStatus,
              marketplaceHold,
              stockShipmentId,
            }) => ({
              orderItemId,
              listingId,
              sku,
              quantity,
              orderDate,
              locationId,
              marketplaceStatus: marketplaceStatus ?? null,
              marketplaceHold,
              fulfilment,
              shipmentId: stockShipmentId,
            }),
          ),
      );
      lookup = { orderId, checkedAt: new Date().toISOString(), items };
      if (!pickup) return lookup;
      if (!items.some((item) => item.locationId === location))
        throw new InputError('Choose a pickup location shown on this order.');
      const shipments = Object.values(sample.byFulfilment)
        .flat()
        .filter(
          (order) =>
            order.locationId === location &&
            order.marketplaceStatus === 'READY_TO_DISPATCH' &&
            !order.marketplaceHold &&
            order.stockShipmentId,
        );
      return {
        shipmentCount: new Set(shipments.map((order) => order.stockShipmentId)).size,
        checkedAt: lookup.checkedAt,
      };
    }
    const auth = await this.access(accountId);
    const verify = () => {
      auth.verify();
      this.requireSetup(scope);
    };
    verify();
    const reader = this.sources.orders;
    if (!auth.token || !reader.readExactOrder)
      throw new InputError('Verify access to this seller before checking an order.', 409);
    try {
      lookup = await reader.readExactOrder(auth.token, orderId);
      verify();
      if (!pickup) return lookup;
      if (!location || !lookup.items.some((item) => item.locationId === location))
        throw new InputError('Choose a pickup location shown on this order.');
      if (!reader.readHandoverCount)
        throw new InputError('Pickup counts are unavailable for this seller.', 502);
      const shipmentCount = await reader.readHandoverCount(auth.token, location);
      verify();
      return { shipmentCount, checkedAt: new Date().toISOString() };
    } catch (cause) {
      verify();
      if (cause instanceof InputError) throw cause;
      throw new InputError(
        cause instanceof FlipkartBillingError
          ? cause.message
          : 'Could not verify the order with Flipkart. Try again.',
        502,
      );
    }
  }

  async check(
    scope: BillingScope,
    input: Record<string, unknown> = {},
    inspection?: { previewFrom?: string; previewRule?: BillingRule; conflictOrderItemId?: string },
    batch?: ScheduledOrderReadBatch,
  ) {
    const { companyId, accountId } = scope;
    const key = JSON.stringify([companyId, accountId]);
    const configuration = () => {
      const billing = this.store.readBilling();
      // A setup preview checks the proposed seller ledger and reference without saving either.
      if (inspection?.previewRule) {
        billing.rules = billing.rules.filter(
          (r) => r.companyId !== companyId || r.accountId !== accountId,
        );
        billing.rules.push({ ...scope, ...inspection.previewRule });
      }
      return stockConfiguration(
        this.store.read(),
        this.store.readMarketplace(),
        billing,
        companyId,
      );
    };
    const ctx = configuration();
    const trackingFrom = this.store.readBillingTrackingStart(companyId);
    const start = trackingFrom ?? inspection?.previewFrom;
    if (!start) throw new InputError('Choose a billing tracking start date first.', 409);
    const from =
      inspection?.previewFrom && inspection.previewFrom < start ? inspection.previewFrom : start;
    const signature = trackedBillCheckSignature(ctx, trackingFrom);
    const previous = this.sessions.get(key);
    const retry = input.retryGroup !== undefined || input.checkId !== undefined;
    const group = billingFulfilments.find((value) => value === input.retryGroup);
    if (retry) {
      if (
        !previous ||
        !group ||
        input.checkId !== previous.id ||
        previous.from !== from ||
        previous.signature !== signature ||
        Date.now() >= previous.expires ||
        !previous.results.some((row) => row.group === group && (row.error || row.invoiceError))
      )
        throw changed();
      for (const guard of previous.guards.values()) guard();
    }
    // A manual check may have completed after the reservation phase of this tick.
    // In that case the older batch cannot replace the more recent source evidence.
    if (batch && previous && previous.to > batch.cutoff(companyId)) batch = undefined;
    const to =
      retry && previous ? previous.to : (batch?.cutoff(companyId) ?? new Date().toISOString());
    const initialStock = this.store.readStockCoverage(companyId);
    const coverage: StockSyncCoverage = {
      companyId,
      from,
      signature: ctx.signature,
      checkedThrough: null,
      orders: (initialStock?.orders ?? []).filter(
        ({ order }) => trackedSince(order, from) && order.orderDate <= to,
      ),
    };
    const rules = rulesForCheck(ctx, coverage, { accountId, orderItemIds: 'all' }, true, false);
    // Exact voucher inspection also checks the invoice references of competing sellers.
    const checkCompetingInvoices =
      !!inspection ||
      rules.some(canMatchWithoutCourierReturn) ||
      coverage.orders.some(
        ({ accountId: seller, order }) =>
          hasAutomaticBillReceipt(order) && rules.some((rule) => rule.accountId === seller),
      ) ||
      rules.some((rule) =>
        this.store
          .readBillingOrders(companyId, rule.accountId, from, to)
          .some(({ order }) => hasAutomaticBillReceipt(order)),
      ) ||
      ctx.billing.links.some(
        (link) =>
          link.companyId === companyId &&
          isInspectedBillLink(link) &&
          rules.some((rule) => rule.accountId === link.accountId),
      );
    const revisions = new Map<string, number>();
    for (const rule of rules) {
      const id = JSON.stringify([companyId, rule.accountId]);
      const current = this.revisions.get(id) ?? 0;
      if (retry && previous?.revisions.get(id) !== current) throw changed();
      revisions.set(id, current);
    }
    const guards = new Map(retry ? previous?.guards : []);
    const verifyAccess = () => {
      for (const guard of guards.values()) guard();
    };
    const verify = () => {
      verifyAccess();
      for (const [id, version] of revisions)
        if ((this.revisions.get(id) ?? 0) !== version) throw changed();
      const current = configuration();
      if (
        current.signature !== ctx.signature ||
        current.reviewState !== ctx.reviewState ||
        this.store.readBillingTrackingStart(companyId) !== trackingFrom
      )
        throw changed();
    };
    const reads: GroupRead[] = [];
    const vouchers = new Map<string, TallySalesBill[]>();
    const byLedger = new Map<string, TallySalesBill[]>();
    let ordersReadAt: string | undefined;
    let billingIssue: string | undefined;
    const unreadableLedgers = new Set<string>();
    const demo = ctx.state.mode === 'demo';
    const identity = { externalId: companyId.slice('tally:'.length), name: ctx.company.name };
    const tally = this.sources.tally(ctx.state.settings.tallyUrl);
    for (const rule of rules) {
      const sample = demo
        ? sampleBills(rule, sampleOrderDate(rule, ctx.state.items, coverage.orders), from, to)
        : null;
      const groups =
        retry && previous
          ? previous.results
              .filter(
                (row) =>
                  row.accountId === rule.accountId &&
                  row.group === group &&
                  (row.error || row.invoiceError),
              )
              .map((row) => row.group)
          : billingFulfilments;
      let token: string | null = null;
      let reader: Pick<BillingSources['orders'], 'readFulfilmentOrders' | 'reconcileStockOrders'> =
        this.sources.orders;
      if (!demo && groups.length) {
        try {
          const auth = await this.access(rule.accountId);
          guards.set(rule.accountId, auth.verify);
          token = auth.token;
          if (batch && token)
            reader = batch.orders(
              this.sources.orders,
              companyId,
              rule.accountId,
              token,
              auth.revision,
            );
        } catch {
          // Missing credentials for one seller must not discard the other reads.
        }
        verifyAccess();
      }
      const carried = this.store
        .readBillingOrders(companyId, rule.accountId, from, to)
        .filter(({ order }) => order.outstandingFrom === from);
      for (const fulfilment of groups) {
        try {
          let orders: FlipkartBillingOrder[];
          let incomplete = false;
          if (sample) orders = sample.byFulfilment[fulfilment];
          else if (token && reader.readFulfilmentOrders)
            orders = await reader.readFulfilmentOrders(
              token,
              from,
              to,
              fulfilment,
              checkCompetingInvoices,
              carried.filter((row) => row.group === fulfilment).map((row) => row.order),
              () => {
                incomplete = true;
              },
            );
          else
            throw new FlipkartBillingError(
              'Verify access to the participating seller account and refresh its listings.',
            );
          reads.push({
            accountId: rule.accountId,
            group: fulfilment,
            orders,
            replacementCheckIncomplete: incomplete ? true : undefined,
          });
        } catch (cause) {
          reads.push({
            accountId: rule.accountId,
            group: fulfilment,
            orders: [],
            error:
              cause instanceof FlipkartBillingError
                ? cause.message
                : 'Could not complete this order check.',
          });
        }
        verifyAccess();
      }
      // Exact seller-fulfilled evidence must also reach the tracked-order
      // review. Receipt confirmation requires a currently observed return.
      if (token && reader.reconcileStockOrders && initialStock && !retry) {
        const sellerGroups = reads.filter(
          (row) =>
            row.accountId === rule.accountId &&
            !row.error &&
            (row.group === 'standard' || row.group === 'selfShip'),
        );
        if (sellerGroups.length === 2) {
          const previous = coverage.orders
            .filter((row) => row.accountId === rule.accountId)
            .map((row) => row.order);
          // The batch reader is scoped to company, seller, token and access revision.
          // Its group arrays identify the period and invoice options. Reuse both
          // reconciled arrays together only when the stock journal also agrees.
          const id = JSON.stringify([companyId, rule.accountId]);
          const prior = batch && this.scheduledReads.get(batch)?.get(id);
          const cached = prior?.reads.filter((row) => row.search);
          const reuse =
            prior?.revision === revisions.get(id) &&
            cached?.length === sellerGroups.length &&
            cached.every(
              (row, i) =>
                row.group === sellerGroups[i].group &&
                row.search?.reader === reader &&
                row.search.orders === sellerGroups[i].orders,
            ) &&
            isDeepStrictEqual(cached[0].search?.history, previous);
          if (batch)
            for (const row of sellerGroups)
              row.search = { reader, orders: row.orders, history: previous };
          if (reuse) {
            for (const [i, row] of sellerGroups.entries()) {
              row.orders = cached[i].orders;
              if (cached[i].replacementCheckIncomplete) row.replacementCheckIncomplete = true;
            }
          } else {
            const original = sellerGroups.flatMap((row) => row.orders);
            const exact = await reader.reconcileStockOrders(
              token,
              original,
              previous,
              checkCompetingInvoices,
              { from, to },
              () => {
                for (const row of sellerGroups) row.replacementCheckIncomplete = true;
              },
            );
            verifyAccess();
            if (exact !== original) {
              // Keep untouched programme reads and their group counts. A supplementary
              // result cannot move a search row to another fulfilment programme.
              const seen = new Map(
                sellerGroups.flatMap((row) =>
                  row.orders.map((order) => [order.orderItemId, row.group] as const),
                ),
              );
              for (const row of sellerGroups) {
                const updates = exact.filter(
                  (order) =>
                    order.stockFulfilment === row.group &&
                    (!seen.has(order.orderItemId) || seen.get(order.orderItemId) === row.group) &&
                    trackedSince(order, from) &&
                    order.orderDate <= to,
                );
                if (!updates.length) continue;
                const changed = new Set(updates.map((order) => order.orderItemId));
                row.orders = [
                  ...row.orders.filter((order) => !changed.has(order.orderItemId)),
                  ...updates,
                ];
              }
            }
          }
        }
      }
      // A retry limited to a competing seller must not advance this seller's search time.
      if (rule.accountId === accountId && groups.length) ordersReadAt = new Date().toISOString();
      let bills = byLedger.get(rule.ledgerId);
      if (!bills) {
        try {
          const args = [identity, rule.ledgerId, saleDay(from), saleDay(to)] as const;
          bills =
            sample?.bills ??
            (await (batch
              ? batch.readSalesBills(tally, ctx.state.settings.tallyUrl, ...args)
              : tally.readSalesBills(...args)));
        } catch (error) {
          if (error instanceof ConnectorUnavailableError) billingIssue = billingConnectorIssue;
          else
            billingIssue ??=
              'Could not read the Tally sales bills for this check. Check the company in Tally and refresh tracked orders.';
          if (inspection && !inspection.previewRule) throw new InputError(billingIssue, 502);
          unreadableLedgers.add(rule.ledgerId);
          bills = [];
        }
        byLedger.set(rule.ledgerId, bills);
      }
      vouchers.set(rule.accountId, bills);
    }
    verify();
    if (!inspection && this.sessions.get(key) !== previous) throw changed();
    const results: GroupResult[] = [
      ...(retry && previous
        ? previous.results
            .filter(
              (old) =>
                !reads.some((row) => row.accountId === old.accountId && row.group === old.group),
            )
            .map((row) => ({ ...row }))
        : []),
      ...reads.map(({ accountId: seller, group, error, orders, replacementCheckIncomplete }) => ({
        replacementCheckIncomplete,
        accountId: seller,
        group,
        error,
        ...(seller === accountId &&
          !error && { observed: orders.map((order) => order.orderItemId) }),
      })),
    ];

    // Merge synchronously with the latest journal after the remote reads. Concurrent
    // stock polls and checks for another seller may have captured additional claims.
    const stock = this.store.readStockCoverage(companyId);
    coverage.orders = (stock?.orders ?? []).filter(
      ({ order }) => trackedSince(order, from) && order.orderDate <= to,
    );
    const stockCoverageCurrent = !!stock && !coverageIssue(stock, ctx.signature, Date.now());
    const stockOrders = new Set(
      stockCoverageCurrent
        ? coverage.orders
            // The stock journal includes bounded holds as well as billable sales.
            // The result and fulfilment group decide which rows show a reservation.
            .filter((e) => e.accountId === accountId)
            .map((e) => e.order.orderItemId)
        : [],
    );
    const groupsByOrder = new Map<string, Set<BillingFulfilment>>();
    for (const rule of rules) {
      const saved = this.store.readBillingOrders(companyId, rule.accountId, from, to);
      const fresh = reads.filter((read) => !read.error && read.accountId === rule.accountId);
      const freshOrders = fresh.flatMap((read) =>
        read.orders.map((order) => ({ group: read.group, order })),
      );
      const observations = [...saved, ...freshOrders];
      if (rule.accountId === accountId)
        for (const { order, group } of observations) {
          const seen = groupsByOrder.get(order.orderItemId) ?? new Set<BillingFulfilment>();
          seen.add(group);
          groupsByOrder.set(order.orderItemId, seen);
        }
      coverage.orders = mergeRetainedBillOrders(
        coverage,
        rule.accountId,
        saved.map((row) => row.order),
        ctx,
      );
      coverage.orders = mergeBillingObservations(
        coverage,
        rule.accountId,
        fresh.flatMap((read) => read.orders),
        ctx,
      );
      const reconciled = new Map(
        coverage.orders
          .filter((row) => row.accountId === rule.accountId)
          .map(({ order }) => [order.orderItemId, order]),
      );
      if (checkCompetingInvoices) {
        const incomplete = new Set(
          observations
            .filter(({ order }) => {
              const current = reconciled.get(order.orderItemId);
              return (
                current &&
                ((current.invoiceLookup === 'failed' && isBillEligible(current)) ||
                  current.shipments?.some(
                    (part) =>
                      part.invoiceLookup === 'failed' &&
                      isBillEligible(shipmentOrder(current, part)),
                  ))
              );
            })
            .map(({ group }) => group),
        );
        for (const result of results) {
          if (result.accountId !== rule.accountId) continue;
          if (incomplete.has(result.group))
            result.invoiceError = 'Invoice numbers could not be verified for some orders.';
          else delete result.invoiceError;
        }
      }
      if (!inspection && fresh.length) {
        const id = JSON.stringify([companyId, rule.accountId]);
        const current = revisions.get(id)!;
        // Peer sellers on the same timer may use precisely the same group reads.
        // Their second pass must leave the first seller's partial group retry valid.
        let journal = batch && this.scheduledReads.get(batch);
        if (batch && !journal) {
          journal = new Map();
          this.scheduledReads.set(batch, journal);
        }
        const prior = journal?.get(id);
        const shared =
          prior?.revision === current &&
          prior.reads.length === fresh.length &&
          fresh.every(
            (row, i) => row.group === prior.reads[i].group && row.orders === prior.reads[i].orders,
          );
        const revision = shared ? current : current + 1;
        journal?.set(id, { revision, reads: fresh });
        this.revisions.set(id, revision);
        revisions.set(id, revision);
        // Programme membership is independent of the order's lifecycle. Update every
        // known membership when the item is observed again, including on a partial retry.
        const seen = new Set(freshOrders.map(({ order }) => order.orderItemId));
        const memberships = new Map<
          string,
          { group: BillingFulfilment; order: FlipkartBillingOrder }
        >();
        for (const { group, order } of observations) {
          if (seen.has(order.orderItemId)) {
            memberships.set(JSON.stringify([group, order.orderItemId]), {
              group,
              order: reconciled.get(order.orderItemId)!,
            });
          }
        }
        this.store.saveBillingOrderObservations(companyId, rule.accountId, [
          ...memberships.values(),
        ]);
      }
    }
    const observed = new Set(results.flatMap((row) => row.observed ?? []));
    const orders = reconcileOrders({ ...ctx, rules }, coverage, vouchers, 'billing');
    const failedGroups = new Map<string, Set<BillingFulfilment>>();
    for (const row of results) {
      if (!row.error) continue;
      const groups = failedGroups.get(row.accountId) ?? new Set<BillingFulfilment>();
      groups.add(row.group);
      failedGroups.set(row.accountId, groups);
    }
    const configured = new Set(ctx.rules.map((rule) => rule.accountId));
    const unreadableBills = new Set(
      rules.filter((rule) => unreadableLedgers.has(rule.ledgerId)).map((rule) => rule.accountId),
    );
    const uncheckedItems = new Map<string, string>();
    for (const { itemId, accountId: peer } of ctx.bindings) {
      if (!itemId || peer === accountId) continue;
      if (!configured.has(peer))
        uncheckedItems.set(
          itemId,
          'Another seller shares this stock item. Confirm its bill matching rule to verify the bill.',
        );
      else if (unreadableBills.has(peer))
        uncheckedItems.set(
          itemId,
          'Another seller shares this stock item and its Tally bills could not be read. Refresh to verify the bill.',
        );
      else if (failedGroups.has(peer))
        uncheckedItems.set(
          itemId,
          'Another seller shares this stock item and its order check is incomplete. Retry to verify the bill.',
        );
    }
    const evidence: CompanyBillEvidence = { ctx, coverage, trackingFrom, vouchers, orders, verify };
    const visible = orders.filter(
      (row) =>
        row.accountId === accountId &&
        (!row.itemId || ctx.items.get(row.itemId)?.companyId === companyId),
    );
    const checks = billingFulfilments.map((type) => {
      const groupResults = results.filter((row) => row.group === type);
      const selected = groupResults.find((row) => row.accountId === accountId);
      const currentItems = new Set(selected?.observed);
      const count =
        selected && !selected.error
          ? visible.filter(({ order }) => currentItems.has(order.orderItemId)).length
          : null;
      const issues: string[] = [];
      for (const row of groupResults) {
        const issue = row.error ?? row.invoiceError;
        if (!issue) continue;
        if (row.accountId === accountId) issues.push(issue);
        else {
          const seller =
            ctx.market.accounts.find((account) => account.id === row.accountId)?.name ??
            row.accountId;
          issues.push(
            row.error
              ? 'Stockbridge could not check orders for ' + seller + '.'
              : 'Stockbridge could not check invoice details for ' + seller + '.',
          );
        }
      }
      return { group: type, count, ...(issues.length > 0 && { error: issues.join(' ') }) };
    });
    const replacementCheckIncomplete = results.some((row) => row.replacementCheckIncomplete);
    const check: Check = {
      ...(replacementCheckIncomplete && { replacementCheckIncomplete: true }),
      id: randomUUID(),
      from,
      to,
      groups: checks,
      observedOrderCount: visible.filter(({ order }) => observed.has(order.orderItemId)).length,
      complete:
        !replacementCheckIncomplete &&
        !billingIssue &&
        checks.every((row) => row.count !== null && !row.error),
      ...(billingIssue && { billingIssue }),
    };
    const checked = {
      ...(inspection?.conflictOrderItemId && {
        conflictObservations: reads
          .filter((row) => !row.error && row.accountId === accountId)
          .flatMap((row) =>
            row.orders
              .filter((o) => o.orderItemId === inspection.conflictOrderItemId)
              .map((order) => ({ order, group: row.group })),
          ),
      }),
      check,
      evidence,
      groupsByOrder,
      stockOrders,
      ...(stockCoverageCurrent && { stockCoverageFrom: stock.from }),
      failedGroups,
      observed,
      unreadableBills,
      uncheckedItems,
    } satisfies ExpandedBillEvidence;
    if (!inspection) {
      await this.availability?.verifyTrackedDeductions(accountId, checked);
      verify();
      check.lastOrdersAt =
        ordersReadAt && !replacementCheckIncomplete && checks.every((row) => row.count !== null)
          ? ordersReadAt
          : this.store.readTrackedBillCheck(companyId, accountId, signature)?.lastOrdersAt;
      if (check.complete) {
        check.lastCompleteAt = new Date().toISOString();
        this.store.saveLastBillingCheck(companyId, accountId, signature, check.lastCompleteAt);
      } else {
        check.lastCompleteAt = this.store.readLastBillingCheck(companyId, accountId, signature);
      }
      this.sessions.set(key, {
        id: check.id,
        from,
        to,
        signature,
        results,
        guards,
        revisions,
        expires: Date.now() + 600_000,
      });
    }
    return checked;
  }
}
