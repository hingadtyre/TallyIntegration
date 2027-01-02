import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { TallyClient } from '../adapters/tally.js';
import { displayWebsiteReservations } from './website-reservations.js';
import { availableForMarketplaces } from '../domain/stock-policy.js';
import {
  billingOnlyMapping,
  calculatedStockMatchesObservation,
  reservationIssue,
} from '../shared/contracts.js';
import {
  draftStockLimitIssue,
  type MarketplaceAccountRecord,
} from '../shared/marketplace-contracts.js';
import type {
  Activity,
  CalculationResult,
  Listing,
  ListingStock,
  InventoryPublishProgress,
  InventoryPublishResult,
  InventoryRefreshProgress,
  InventoryRefreshResult,
  Proposal,
  Review,
  Snapshot,
} from '../shared/contracts.js';
import type { InventoryPublication, MarketplaceService } from './marketplace-service.js';
import { isVerifiedSale, trackedSince } from '../shared/stock-coverage.js';
import { canMapOrderForBilling } from './billing-matcher.js';
import { offlineRetryCheck, savedReservations } from './saved-calculation.js';
import { coverageIssue } from './stock-availability.js';
import { checkManualKeepBack } from './marketplace-keep-back.js';
import { pickupChoices, verifyOrderMapping } from './marketplace-catalog.js';
import { checkCalculationStock, proposalInputs, saveCalculation } from './inventory-calculation.js';
import { inventoryTarget, type CalculatedReview } from './inventory-publication.js';
import { blocksListing } from './marketplace-publication.js';
import { AutomationReviews, indexAutomationCatalog } from './automation-preview.js';
import { recordActivity } from './activity.js';
import { createBackup } from './backups.js';
import { Diagnostics } from './diagnostics.js';
import { PollingLoop, type PollingTimers } from './polling.js';
import {
  describeReviewPolicy,
  desiredStock,
  isStaleProposal,
  prepareProposal,
  requireStockSource,
} from './proposals.js';
import { saveSettings } from './settings.js';
import { StockRefresh, type TallyReaderFactory } from './stock-refresh.js';
import { ScheduledOrderReadBatch } from './scheduled-order-reads.js';
import { stockConfiguration } from './stock-configuration.js';
import type { InventoryReservationScope, Store } from './store.js';
import {
  hasCurrentTallyObservation,
  InputError,
  requireCompany,
  requireListings,
  requireWholeNumber,
} from './validation.js';

export { InputError } from './validation.js';

interface InventoryDependencies {
  hosted?: () => { connectorStatus?: Snapshot['connectorStatus']; readOnly: boolean };
  marketplaces?: MarketplaceService;
  diagnostics?: Diagnostics;
  createTallyReader?: TallyReaderFactory;
  timers?: PollingTimers;
}

interface StockPass {
  tallyPoll: boolean;
  phase: 'zero stock' | 'reservations' | 'pending stock';
  ordersChecked: number;
  orderFailures: number;
  reservationIssues: string[];
  blockedItems: Map<string, string>;
  updates: Map<string, InventoryPublication>;
  refusedVersions: Map<string, string>;
  warnings: Map<string, { companyId: string; name: string; reason: string; listings: Listing[] }>;
}

interface ReservationScan {
  companyId: string;
  pending: Promise<string | void>;
  blockedItems: Map<string, string>;
}

function verifyPauseVersion(listings: Listing[], version: unknown) {
  if (version !== undefined && (listings.length !== 1 || listings[0].version !== version))
    throw new InputError(
      'The listing changed. Refresh before changing its Tally sync setting.',
      409,
    );
}

function reservationScopeKey(companyId: string, scope: InventoryReservationScope) {
  return JSON.stringify([companyId, scope.from, scope.signature, scope.generation]);
}

function draftReviewProblem(
  state: Snapshot,
  listing: Listing,
  draft: Proposal | undefined,
  companyId: string,
  catalog: ReturnType<typeof indexAutomationCatalog> | null,
): string | null {
  if (!draft)
    return (
      listing.proposalIssue ??
      (listing.paused
        ? 'Choose Resume sync or save a quantity first.'
        : 'Calculate or save a proposal first.')
    );
  const issue = draftStockLimitIssue(draft.quantity);
  if (issue) return issue;
  if (draft.stale) {
    if (!draft.edited && listing.itemId) {
      const check = state.inventoryReservations?.[companyId];
      const reason =
        !check?.usingSaved?.[listing.itemId] && reservationIssue(check, listing.itemId);
      if (reason) return reason;
      if (listing.proposalIssue) return listing.proposalIssue;
    }
    return 'Source, mapping or policy changed. Review a fresh proposal.';
  }
  try {
    if (catalog) {
      const destinations = catalog.listingsFor(listing);
      const [destination] = destinations;
      if (destinations.length !== 1 || !destination.observedAt)
        return 'Refresh listings to verify this listing and pickup location.';
      if (
        catalog
          .changesFor(destination)
          .some((change) => blocksListing(change, listing.accountId, destination.id))
      )
        return 'Check the previous update result in Marketplaces before publishing this listing.';
      inventoryTarget(
        state,
        {
          companyId,
          listingId: listing.id,
          itemVersion: draft.itemVersion,
          listingVersion: draft.listingVersion,
          draft,
        },
        destination,
        undefined,
        'review',
      );
    } else {
      requireStockSource(state, listing);
    }
    return null;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return error.message;
  }
}

function describeStockPass(pass: StockPass, store: Store) {
  const messages = [];
  if (pass.orderFailures) messages.push('Marketplace order check incomplete. See Activity.');
  else if (!pass.ordersChecked) messages.push('Order tracking for stock is off.');
  else if (!pass.reservationIssues.length)
    messages.push('Checked marketplace orders for stock reservations.');
  messages.push(...new Set(pass.reservationIssues));

  // A scheduled read may have confirmed an earlier write while later listings ran.
  // Use only the same completed request. Never infer confirmation from a matching SKU.
  const updates = [...pass.updates.values()];
  const confirmedIds = new Set<string>();
  if (updates.some((row) => row.pendingChangeId)) {
    for (const change of store.readMarketplace().changes) {
      if (change.state === 'confirmed' && change.stockRequestFinality === 'completed')
        confirmedIds.add(change.id);
    }
  }
  const rows = updates.filter(
    (row) =>
      row.status !== 'confirmed' && !(row.pendingChangeId && confirmedIds.has(row.pendingChangeId)),
  );
  const confirmed = updates.length - rows.length;
  const unchanged = rows.filter(
    (row) => row.status === 'unchanged' && !row.unchangedCalculation,
  ).length;
  const rechecked = rows.filter((row) => row.unchangedCalculation).length;
  const waiting = rows.filter((row) => row.waitingFor === 'listing').length;
  const awaitingConfirmation = rows.filter((row) => row.waitingFor === 'confirmation').length;
  const attention = rows.length - unchanged - rechecked - waiting - awaitingConfirmation;
  if (confirmed)
    messages.push(
      `${confirmed} stock ${confirmed === 1 ? 'update confirmed' : 'updates confirmed'}.`,
    );
  if (unchanged) messages.push(`${unchanged} already at the calculated stock.`);
  if (rechecked)
    messages.push(
      `The stock calculation stayed the same for ${rechecked} ${rechecked === 1 ? 'listing' : 'listings'}. No update was sent.`,
    );
  if (waiting)
    messages.push(
      `${waiting} waiting for a Flipkart listing check. Stockbridge will retry automatically.`,
    );
  if (awaitingConfirmation)
    messages.push(`${awaitingConfirmation} sent to Flipkart and awaiting stock confirmation.`);
  if (attention)
    messages.push(
      `${attention} stock ${attention === 1 ? 'update needs' : 'updates need'} attention. See Activity.`,
    );
  if (!updates.length) messages.push('No eligible stock updates were queued.');
  return {
    message: messages.join(' '),
    partial:
      pass.orderFailures > 0 ||
      pass.reservationIssues.length > 0 ||
      attention > 0 ||
      waiting > 0 ||
      awaitingConfirmation > 0,
  };
}

/** Application commands own inventory transactions; collaborators own external work. */
export class InventoryService {
  readonly diagnostics: Diagnostics;
  private readonly stockRefresh: StockRefresh;
  private readonly inventoryRefreshes = new Set<Promise<unknown>>();
  private readonly refreshImports = new Map<string, InventoryRefreshProgress>();
  private readonly activeRefreshes = new Set<InventoryRefreshProgress>();
  private readonly recentRefreshes: InventoryRefreshProgress[] = [];
  private tallySync?: Promise<void>;
  private tallySyncRequested = false;
  private readonly instanceId = randomUUID();
  private readonly inventoryVisits = new Map<string, { scope: string; pending?: Promise<void> }>();
  private readonly reservationScans = new Map<string, ReservationScan>();
  private readonly automaticUpdates = new Map<string, Promise<InventoryPublication>>();
  private readonly plannedUpdates = new Map<string, StockPass>();
  private readonly confirmedRetries = new Map<string, string | number>();
  private intervals: ReturnType<Store['readPollingIntervals']>;
  private readonly polling: PollingLoop;
  private readonly catalogPolling: PollingLoop;
  private readonly orderPolling: PollingLoop;
  private readonly billingPolling: PollingLoop;
  private readonly confirmationPolling: PollingLoop;
  private readonly draftPolling: PollingLoop;
  private readonly draftClock: () => number;
  private readonly blockedDrafts = new Map<string, { inputs: string; retryAt: number }>();
  private readonly publishingBatches = new WeakSet<object>();
  private readonly pendingOrderWakes = new Map<string, object | undefined>();
  private orderWake: Promise<void> | null = null;
  private unsubscribeOrders?: () => void;
  private readonly marketplaces?: MarketplaceService;
  readonly automationReviews: AutomationReviews;
  private readonly reviews = new Map<
    string,
    {
      review: Review;
      publishing?: InventoryPublishProgress;
      drafts: Map<string, Proposal>;
      calculated: Map<string, CalculatedReview>;
    }
  >();

  constructor(
    readonly store: Store,
    private readonly dependencies: InventoryDependencies = {},
  ) {
    this.diagnostics =
      dependencies.diagnostics ?? new Diagnostics(join(dirname(store.file), 'diagnostics.ndjson'));
    this.marketplaces = dependencies.marketplaces;
    this.draftClock = () => dependencies.timers?.now() ?? Date.now();
    this.automationReviews = new AutomationReviews(store, this.marketplaces);
    const createReader =
      dependencies.createTallyReader ?? ((endpoint) => new TallyClient(endpoint));
    this.stockRefresh = new StockRefresh(store, createReader, this.diagnostics);
    this.intervals = store.readPollingIntervals();
    const liveMarketplace = () => !!this.marketplaces && store.mode === 'live';
    this.polling = new PollingLoop({
      task: async () => {
        const success = await this.stockRefresh.run();
        this.requestTallySync();
        return success;
      },
      backoffOnFailure: false,
      intervalMilliseconds: () => this.intervals.tallySeconds * 1000,
      enabled: () => store.mode === 'live',
      nextRunChanged: (nextPoll) =>
        store.update((state) => {
          state.connection.nextPoll = nextPoll;
        }),
      unexpectedError: (error) => this.diagnostics.error('scheduler', error),
      timers: dependencies.timers,
    });
    this.catalogPolling = new PollingLoop({
      task: () => this.marketplaces?.refreshInventoryAccounts() ?? Promise.resolve(true),
      intervalMilliseconds: () => this.intervals.catalogSeconds * 1000,
      enabled: liveMarketplace,
      nextRunChanged: () => {},
      unexpectedError: (error) => this.diagnostics.error('catalog-refresh', error),
      timers: dependencies.timers,
    });
    this.orderPolling = new PollingLoop({
      task: async () => {
        const pass = await this.syncPending(undefined, 'order-poll', new ScheduledOrderReadBatch());
        return pass.orderFailures === 0;
      },
      intervalMilliseconds: () => this.intervals.marketplaceSeconds * 1000,
      enabled: liveMarketplace,
      nextRunChanged: () => {},
      unexpectedError: (error) => this.diagnostics.error('order-sync', error),
      timers: dependencies.timers,
    });
    // A stock pass can span several intervals, including while a manual refresh owns its queue.
    this.billingPolling = new PollingLoop({
      task: () => this.checkScheduledBills(),
      intervalMilliseconds: () => this.intervals.marketplaceSeconds * 1000,
      enabled: liveMarketplace,
      nextRunChanged: () => {},
      unexpectedError: (error) => this.diagnostics.error('tracked-billing', error),
      timers: dependencies.timers,
    });
    this.confirmationPolling = new PollingLoop({
      task: async () => {
        await this.marketplaces?.recheckStockSubmissions(this.draftClock());
        return true;
      },
      intervalMilliseconds: () => 30_000,
      enabled: liveMarketplace,
      nextRunChanged: () => {},
      unexpectedError: (error) => this.diagnostics.error('stock-confirmation', error),
      timers: dependencies.timers,
    });
    this.draftPolling = new PollingLoop({
      task: () => this.refreshStaleDrafts(this.draftClock()),
      intervalMilliseconds: () => 15_000,
      enabled: () => true,
      nextRunChanged: () => {},
      unexpectedError: (error) => this.diagnostics.error('draft-refresh', error),
      timers: dependencies.timers,
    });
  }

  snapshot(): Snapshot {
    const state = this.store.read();
    this.stockRefresh.describeConnection(state);
    if (this.activeRefreshes.size || this.recentRefreshes.length)
      state.inventoryRefreshes = [...this.activeRefreshes, ...this.recentRefreshes].map(
        (progress) => ({ ...progress }),
      );
    if (this.dependencies.hosted) {
      state.hosted = true;
      const hosted = this.dependencies.hosted();
      state.needsComputer = !hosted.connectorStatus;
      state.connectorStatus = hosted.connectorStatus;
      if (hosted.readOnly) state.hostedReadOnly = true;
    }
    state.publishingEnabled = !!this.marketplaces && !state.hostedReadOnly;
    const market = this.store.readMarketplace();
    const catalog = indexAutomationCatalog(market);
    for (const row of state.listings) {
      const matches = catalog.listingsFor(row);
      if (matches.length !== 1) continue;
      const [listing] = matches;
      if (!listing.observedAt) continue;
      if (row.skuMappingId === listing.id && (!row.location || !listing.locations.length)) {
        if (!row.location) row.pickupChoices = pickupChoices(market.listings, listing);
      } else if (
        !row.observedAt ||
        !listing.locations.some((location) => location.id === row.location)
      ) {
        continue;
      }
      row.productId = listing.productId;
      row.marketplaceListingId = listing.id;
      if (state.mode === 'live' && listing.productUrl) row.productUrl = listing.productUrl;
    }
    state.preferenceScope = this.store.preferenceScope;
    state.shops = this.store.shopSummaries();
    state.inventoryReservations = this.store.readInventoryReservations();
    displayWebsiteReservations(this.store.websitePools(), state.inventoryReservations, state);
    this.marketplaces?.describeAutomation(state, market, state.listings, catalog);
    const marketplaceAccounts = new Map(market.accounts.map((account) => [account.id, account]));
    for (const account of state.accounts) {
      const seller = marketplaceAccounts.get(account.id);
      if (seller) {
        account.lastRefreshedAt = seller.lastRefreshedAt;
        if (seller.lastRefreshFailed) account.lastRefreshFailed = true;
        if (seller.connectionCheckedAt) account.connectionCheckedAt = seller.connectionCheckedAt;
        if (seller.connectionCheckFailed) account.connectionCheckFailed = true;
      }
    }
    for (const company of state.companies) {
      const coverage = this.store.readInventoryReservationScope(company.id);
      if (!coverage) continue;
      company.stockTrackingFrom = coverage.from;
      if (this.marketplaces) {
        const scope = reservationScopeKey(company.id, coverage);
        const visit = this.inventoryVisits.get(company.id);
        if (visit?.scope !== scope) company.reservationCheckOnOpen = this.instanceId + ':' + scope;
        if (this.reservationScans.has(scope) || (visit?.scope === scope && visit.pending))
          company.checkingReservations = true;
      }
    }
    if (state.mode === 'live') {
      const visibleAccounts = new Set(marketplaceAccounts.keys());
      // Older releases saved a placeholder seller before any account was added.
      // Hide unused records from the selector without deleting names or history.
      for (const listing of state.listings) visibleAccounts.add(listing.accountId);
      state.accounts = state.accounts.filter((account) => visibleAccounts.has(account.id));
    }
    const listings = new Map(state.listings.map((listing) => [listing.id, listing]));
    const items = new Map(state.items.map((item) => [item.id, item]));
    state.proposals.forEach((draft) => {
      const listing = listings.get(draft.listingId);
      const item = listing?.itemId ? items.get(listing.itemId) : undefined;
      draft.stale = isStaleProposal(state, draft, listing, item);
      if (!item || !listing || draft.edited) return;
      if (
        draft.stale &&
        !listing.proposalIssue &&
        !reservationIssue(state.inventoryReservations?.[item.companyId], item.id)
      )
        return;
      const problem = draftReviewProblem(
        state,
        listing,
        draft,
        item.companyId,
        this.marketplaces ? catalog : null,
      );
      if (problem) draft.reviewProblem = problem;
    });
    return state;
  }

  log(
    operation: string,
    message: string,
    level: Activity['level'] = 'info',
    requestId?: string,
  ): void {
    this.diagnostics.write(operation, message, level, requestId);
  }

  logs(): string {
    return this.diagnostics.read();
  }

  calculate(
    companyId: unknown,
    ids: unknown,
    zero = false,
    allowPartialZero = false,
  ): CalculationResult {
    const state = this.store.read();
    const selected = requireListings(state, companyId, ids).filter((row) => zero || !row.paused);
    if (!selected.length) return { ...this.snapshot(), calculation: [] };
    const calculation = saveCalculation(this.store, state, String(companyId), selected, {
      zero,
      explicit: zero ? undefined : 'calculate',
      strict: selected.length === 1 || (zero && !allowPartialZero),
    });
    for (const row of calculation) if (row.status === 'ready') this.proposalReplaced(row.listingId);
    return { ...this.snapshot(), calculation };
  }

  async calculateAvailable(
    companyId: unknown,
    ids: unknown,
    action: 'calculate' | 'resume' = 'calculate',
    listingVersion?: unknown,
  ): Promise<CalculationResult> {
    const state = this.store.readStockWithoutActivity();
    const listings = requireListings(state, companyId, ids);
    if (action === 'resume') verifyPauseVersion(listings, listingVersion);
    const selected = listings.filter((row) => row.paused === (action === 'resume'));
    const calculation = selected.length
      ? await this.calculateListings(state, String(companyId), selected, { explicit: action })
      : [];
    const result = this.snapshot();
    const retiredIds = new Set(
      action === 'resume' ? state.proposals.map((draft) => draft.listingId) : [],
    );
    for (const draft of result.proposals) retiredIds.delete(draft.listingId);
    for (const row of calculation)
      if (row.status === 'ready' || retiredIds.has(row.listingId))
        this.proposalReplaced(row.listingId);
    if (action === 'calculate') {
      for (const listing of listings)
        if (listing.paused) calculation.push({ listingId: listing.id, status: 'skipped-paused' });
    }
    return { ...result, calculation };
  }

  private async calculateListings(
    state: ListingStock,
    companyId: string,
    selected: Listing[],
    options: { refreshStale?: boolean; explicit?: 'calculate' | 'resume' },
  ) {
    if (options.explicit === 'calculate') {
      return saveCalculation(this.store, state, companyId, selected, {
        explicit: 'calculate',
        savedReservations:
          state.mode === 'live' || this.store.readStockCoverage(companyId)
            ? savedReservations(this.store, state, companyId, selected)
            : undefined,
      });
    }
    const marketplaces = this.marketplaces;
    if (options.explicit === 'resume' && marketplaces)
      return marketplaces.prepareResume(state, companyId, selected);
    const batch = {};
    const sources =
      marketplaces && this.store.readInventoryReservationScope(companyId)
        ? await checkCalculationStock(state, selected, (itemId) =>
            marketplaces.availableStock(companyId, itemId, batch, 'preview'),
          )
        : undefined;
    return saveCalculation(this.store, state, companyId, selected, {
      sources,
      refreshStale: options.refreshStale,
      explicit: options.explicit,
    });
  }

  /** Refresh saved calculations, including paused destinations and companies with sync off. */
  private async refreshStaleDrafts(now: number): Promise<boolean> {
    const state = this.store.readStockWithoutActivity();
    const stale = new Set(
      state.proposals
        .filter((draft) => !draft.edited && isStaleProposal(state, draft))
        .map((draft) => draft.listingId),
    );
    for (const row of state.listings) {
      if (row.orderProposalPending) stale.add(row.id);
    }
    for (const id of this.blockedDrafts.keys()) {
      if (!stale.has(id)) this.blockedDrafts.delete(id);
    }
    if (!stale.size) return true;
    const companies = new Map(state.items.map((item) => [item.id, item.companyId]));
    for (const company of state.companies) {
      const selected = state.listings.filter((row) => {
        if (!stale.has(row.id) || !row.itemId || companies.get(row.itemId) !== company.id)
          return false;
        const block = this.blockedDrafts.get(row.id);
        return !block || now >= block.retryAt || block.inputs !== proposalInputs(state, row);
      });
      if (!selected.length) continue;
      await this.refreshListingDrafts(state, company.id, selected, now);
    }
    return true;
  }

  private async refreshListingDrafts(
    state: ListingStock,
    companyId: string,
    selected: Listing[],
    now: number,
  ) {
    const rows = await this.calculateListings(state, companyId, selected, {
      refreshStale: true,
    });
    for (const row of rows) {
      if (row.status === 'blocked') {
        const listing = selected.find((listing) => listing.id === row.listingId)!;
        this.blockedDrafts.set(row.listingId, {
          inputs: proposalInputs(state, listing),
          retryAt: now + 120_000,
        });
      } else {
        this.blockedDrafts.delete(row.listingId);
      }
    }
  }

  edit(
    companyId: unknown,
    listingId: unknown,
    value: unknown,
    listingVersion?: unknown,
    previousManualQuantity?: unknown,
  ): Snapshot {
    this.store.update((state) => {
      const listing = requireListings(state, companyId, [listingId])[0];
      if (listingVersion !== undefined && listing.version !== listingVersion)
        throw new InputError(
          'The listing changed. Review the current mapping and re-enter your draft.',
          409,
        );
      const quantity = requireWholeNumber(value, 'Proposed quantity');
      if (previousManualQuantity !== undefined) {
        const saved = state.proposals.find(
          (proposal) => proposal.listingId === listing.id && proposal.edited,
        );
        if (previousManualQuantity !== (saved?.quantity ?? null))
          throw new InputError(
            'The saved draft changed. Check the latest draft before entering a quantity.',
            409,
          );
      }
      if (quantity > desiredStock(state, listing, 'manual-ceiling')) {
        throw new InputError(
          'Proposed stock exceeds the normal calculation for the available complete packs.',
        );
      }
      const draft = prepareProposal(state, listing, quantity);
      if (!listing.orderProposalPending) delete listing.proposalIssue;
      state.proposals = [...state.proposals.filter((row) => row.listingId !== listing.id), draft];
      recordActivity(
        state,
        'edit-proposal',
        `Draft saved for review. Publish ${quantity} and pause Tally sync.`,
        {
          companyId: String(companyId),
          listingId: listing.id,
        },
      );
    });
    this.proposalReplaced(String(listingId));
    return this.snapshot();
  }

  async inventoryReservations(companyId: unknown, saveForInventory = true) {
    const company = requireCompany(this.store.read(), companyId);
    if (!this.marketplaces) throw new InputError('Reservation check needed.', 409);
    return this.marketplaces.inventoryReservations(company.id, saveForInventory);
  }

  /** The first Inventory visit after restart verifies the saved display in the background. */
  async openInventoryReservations(companyId: unknown) {
    const state = this.store.read();
    const company = requireCompany(state, companyId);
    const coverage = this.store.readInventoryReservationScope(company.id);
    if (!this.marketplaces || !coverage) throw new InputError('Confirm starting stock first.', 409);
    const scope = reservationScopeKey(company.id, coverage);
    const existing = this.inventoryVisits.get(company.id);
    if (existing?.scope === scope) {
      await existing.pending;
      return { ok: true };
    }
    const visit: { scope: string; pending?: Promise<void> } = { scope };
    this.inventoryVisits.set(company.id, visit);
    const check = async () => {
      if (company.stockIssue) {
        const attemptedAt = new Date().toISOString();
        // On restart the saved stock stays visible until this company's first Tally read.
        await this.polling.runScoped(async () => {
          if (requireCompany(this.store.read(), company.id).stockIssue)
            await this.stockRefresh.run(company.id);
        });
        const current = this.store.read();
        const currentScope = this.store.readInventoryReservationScope(company.id);
        if (!currentScope || reservationScopeKey(company.id, currentScope) !== scope)
          throw new InputError('The stock source changed. Check the current company again.', 409);
        if (requireCompany(current, company.id).stockIssue && !company.lastSuccess) {
          const reason =
            'Could not verify Tally stock. Check the company connection and refresh inventory.';
          this.store.saveInventoryReservationCheck(
            company.id,
            attemptedAt,
            {},
            {},
            {
              scope: coverage,
              complete: true,
              companyIssue: reason,
            },
          );
          throw new InputError(reason, 409);
        }
      }
      // A first visit may share a scheduled verification. Opening Inventory on its own
      // uses the display check and leaves ordinary sale-triggered dispatch to the stock scheduler.
      const scheduled = this.reservationScans.get(scope);
      if (scheduled) await scheduled.pending;
      else await this.inventoryReservations(company.id);
    };
    visit.pending = check();
    try {
      await visit.pending;
    } finally {
      delete visit.pending;
    }
    return { ok: true };
  }

  private checkCompanyReservations(companyId: string, scope: string, batch: object) {
    const running = this.reservationScans.get(scope);
    if (running) return running;
    const blockedItems = new Map<string, string>();
    const pending = this.marketplaces!.checkStockOrders(companyId, batch, blockedItems).finally(
      () => this.reservationScans.delete(scope),
    );
    const scan = { companyId, pending, blockedItems };
    this.reservationScans.set(scope, scan);
    return scan;
  }

  async previewKeepBack(companyId: unknown, itemId: unknown) {
    const state = this.store.read();
    const company = requireCompany(state, companyId);
    const item = state.items.find((row) => row.id === itemId && row.companyId === company.id);
    if (!item) throw new InputError('Select a stock item in this Tally company.');
    if (!this.marketplaces) throw new InputError('Order verification is unavailable.', 409);
    if (item.keepBackPreviousUnit !== undefined) {
      const reservations = (await this.inventoryReservations(company.id, false))[item.id];
      if (!reservations || reservations.itemVersion !== item.version)
        throw new InputError(
          'Refresh this stock item and check its order reservations again.',
          409,
        );
      return {
        physical: reservations.physical,
        reservedUnits: reservations.units,
        itemVersion: item.version,
        ...(reservations.sources && { savedInputs: true }),
      };
    }
    const evidence = await this.marketplaces.availableStock(
      company.id,
      item.id,
      undefined,
      'sync-preview',
    );
    evidence.verify();
    return {
      physical: evidence.physical,
      reservedUnits: evidence.reservedUnits,
      itemVersion: evidence.itemVersion,
      ...(evidence.fallback && { savedInputs: true, oldestSavedAt: evidence.oldestSavedAt }),
    };
  }

  setKeepBack(companyId: unknown, itemId: unknown, itemVersion: unknown, units: unknown): Snapshot {
    if (
      typeof units !== 'number' ||
      !Number.isFinite(units) ||
      units < 0 ||
      units > Number.MAX_SAFE_INTEGER
    ) {
      throw new InputError('Enter a valid keep-back quantity of zero or more.');
    }
    if (typeof itemVersion !== 'number' || !Number.isSafeInteger(itemVersion) || itemVersion < 0) {
      throw new InputError('The saved stock item version is required.');
    }
    this.store.update((state) => {
      const company = requireCompany(state, companyId);
      const item = state.items.find((row) => row.id === itemId && row.companyId === company.id);
      if (!item) throw new InputError('Select a stock item in this Tally company.');
      if (item.keepBackUnits === units && item.keepBackPreviousUnit === undefined) return;
      if (
        item.keepBackPreviousUnit !== undefined &&
        (!item.observedAt ||
          !item.unit ||
          company.stockIssue ||
          !hasCurrentTallyObservation(state, company, item.observedAt))
      )
        throw new InputError(
          'Refresh the Tally item and its current unit before confirming the quantity to keep back.',
          409,
        );
      if (item.version !== itemVersion) {
        throw new InputError(
          'The stock item changed. Refresh it before saving the keep-back quantity.',
          409,
        );
      }
      item.keepBackUnits = units;
      delete item.keepBackPreviousUnit;
      item.version++;
      for (const row of state.listings)
        if (row.itemId === item.id) this.marketplaces?.supersedeInventoryReview(row.id);
      if (company.automation) {
        for (const listing of state.listings) {
          if (listing.itemId === item.id && listing.verified && !listing.paused) {
            listing.syncPendingItemVersion = item.version;
          }
        }
      }
      recordActivity(
        state,
        'item-keep-back',
        `${item.name}: ${units} ${item.unit} kept back from marketplaces.`,
        { companyId: company.id },
      );
    });
    this.draftPolling.wake();
    return this.snapshot();
  }

  async pause(
    companyId: unknown,
    ids: unknown,
    paused: unknown,
    listingVersion?: unknown,
  ): Promise<Snapshot> {
    if (typeof paused !== 'boolean') throw new InputError('Pause must be true or false.');
    if (!paused) return this.calculateAvailable(companyId, ids, 'resume', listingVersion);
    const decisions = this.store.update((state) => {
      const listings = requireListings(state, companyId, ids);
      verifyPauseVersion(listings, listingVersion);
      for (const listing of listings) {
        const draft = state.proposals.find((row) => row.listingId === listing.id);
        if (draft) delete draft.resumeOnPublish;
        if (!listing.paused) {
          delete listing.fallbackSyncQuantity;
          delete listing.proposalIssue;
          listing.paused = true;
          listing.syncPendingItemVersion = null;
          listing.orderSyncPending = null;
          listing.version++;
        }
        recordActivity(
          state,
          'pause',
          `${listing.sku}: automatic publication paused. Stock policy retained.`,
          { companyId: String(companyId), listingId: listing.id },
        );
      }
      return listings.map((listing) => listing.id);
    });
    for (const id of decisions) this.marketplaces?.supersedeInventoryReview(id);
    return this.snapshot();
  }

  automation(companyId: unknown, enabled: unknown): Snapshot {
    if (typeof enabled !== 'boolean')
      throw new InputError('Choose whether to enable automatic stock updates.');
    this.store.update((state) => {
      const company = requireCompany(state, companyId);
      if (company.automation === enabled) return;
      this.automationReviews.companySettingChanged(company.id);
      company.automation = enabled;
      for (const listing of state.listings) {
        const item = state.items.find(
          (row) => row.id === listing.itemId && row.companyId === company.id,
        );
        if (item) {
          delete listing.fallbackSyncQuantity;
          listing.orderSyncPending = null;
          listing.syncPendingItemVersion =
            enabled && !listing.paused && listing.verified ? item.version : null;
        }
      }
      recordActivity(
        state,
        'automation',
        `${company.name}: automatic Inventory updates ${enabled ? 'enabled' : 'disabled'}.`,
        { companyId: company.id },
      );
    });
    return this.snapshot();
  }

  review(companyId: unknown, ids: unknown): Review {
    const state = this.snapshot();
    const catalog = this.marketplaces ? indexAutomationCatalog(this.store.readMarketplace()) : null;
    const calculated = new Map<string, CalculatedReview>();
    const selected = requireListings(state, companyId, ids);
    const rows = selected.flatMap((listing) => {
      const draft = state.proposals.find((row) => row.listingId === listing.id);
      if (calculatedStockMatchesObservation(listing, draft)) return [];
      const problem =
        draft?.reviewProblem ??
        draftReviewProblem(state, listing, draft, String(companyId), catalog);
      if (!problem && draft && !draft.edited && this.marketplaces && catalog)
        calculated.set(
          listing.id,
          this.marketplaces.captureCalculatedReview(
            state,
            listing,
            catalog.listingsFor(listing)[0],
          ),
        );
      const seller = state.accounts.find((row) => row.id === listing.accountId);
      return {
        listingId: listing.id,
        sku: listing.sku,
        account: seller?.name ?? 'Unknown account',
        marketplace: seller?.marketplace,
        location: listing.location,
        quantity: draft?.quantity ?? null,
        observed: listing.observedAt ? listing.observed : null,
        policy: describeReviewPolicy(listing, draft),
        paused: listing.paused,
        stale: draft?.stale ?? false,
        problem,
        canDiscard: !!draft,
      };
    });
    // Capture exact destinations; neither a later filter nor a new row enlarges this review.
    const review: Review = {
      id: randomUUID(),
      companyId: String(companyId),
      createdAt: new Date().toISOString(),
      rows,
      ...(selected.length > rows.length && { matchedCount: selected.length - rows.length }),
      publishingEnabled: state.publishingEnabled,
    };
    const reviewedIds = new Set(rows.map((row) => row.listingId));
    for (const [key, value] of this.reviews)
      if (
        !value.publishing &&
        (Date.now() - Date.parse(value.review.createdAt) > 900_000 || this.reviews.size >= 50)
      )
        this.reviews.delete(key);
    this.reviews.set(review.id, {
      review,
      drafts: new Map(
        state.proposals
          .filter((row) => reviewedIds.has(row.listingId))
          .map((row) => [row.listingId, row]),
      ),
      calculated,
    });
    return review;
  }

  async prepareReview(companyId: unknown, ids: unknown): Promise<Review> {
    const review = this.review(companyId, ids);
    const marketplaces = this.marketplaces;
    const drafts = this.capturedReview(review.id).drafts;
    const manualRows = review.rows.filter(
      (row) => !row.problem && drafts.get(row.listingId)?.edited && (row.quantity ?? 0) > 0,
    );
    if (!marketplaces || !manualRows.length) return review;
    const state = this.store.read();
    const catalog = indexAutomationCatalog(this.store.readMarketplace());
    const batch = {};
    for (const row of manualRows) {
      const mapped = state.listings.find((listing) => listing.id === row.listingId);
      if (!mapped) continue;
      const [destination] = catalog.listingsFor(mapped);
      if (!destination || row.quantity === null) continue;
      const checked = await checkManualKeepBack(
        state,
        destination,
        row.location,
        (company, item) => marketplaces.availableStock(company, item, batch, 'preview'),
        this.store,
      );
      if (
        checked &&
        (checked.review.completePacks === null || row.quantity > checked.review.completePacks)
      )
        row.keepBackWarning = checked.review;
    }
    return review;
  }

  private proposalReplaced(listingId: string) {
    // Separate browser windows can review the same draft. Replacing it invalidates
    // that row in every open review, even for identical quantities saved in one clock tick.
    for (const capture of this.reviews.values()) capture.drafts.delete(listingId);
    this.marketplaces?.supersedeInventoryReview(listingId);
  }

  private capturedReview(reviewId: unknown) {
    const captured = typeof reviewId === 'string' ? this.reviews.get(reviewId) : undefined;
    if (
      !captured ||
      captured.publishing ||
      Date.now() - Date.parse(captured.review.createdAt) > 900_000
    )
      throw new InputError('Open a fresh Inventory review to continue.', 409);
    return captured;
  }

  discardReviewProposal(
    reviewId: unknown,
    listingId: unknown,
  ): { review: Review; snapshot: Snapshot } {
    const captured = this.capturedReview(reviewId);
    const row = captured.review.rows.find((entry) => entry.listingId === listingId);
    if (!row?.canDiscard) throw new InputError('Choose a saved proposal in this review.', 409);
    const draft = captured.drafts.get(row.listingId);
    if (!draft)
      throw new InputError(
        'The saved proposal changed. Open a fresh review before discarding it.',
        409,
      );
    this.store.update((state) => {
      const current = state.proposals.find((row) => row.listingId === listingId);
      if (
        !current ||
        current.createdAt !== draft.createdAt ||
        current.quantity !== draft.quantity ||
        current.edited !== draft.edited ||
        current.calculated !== draft.calculated ||
        current.itemVersion !== draft.itemVersion ||
        current.listingVersion !== draft.listingVersion ||
        current.ruleVersion !== draft.ruleVersion ||
        current.resumeOnPublish !== draft.resumeOnPublish
      )
        throw new InputError(
          'The saved proposal changed. Open a fresh review before discarding it.',
          409,
        );
      state.proposals = state.proposals.filter((row) => row.listingId !== listingId);
    });
    this.proposalReplaced(draft.listingId);
    const review = {
      ...captured.review,
      id: randomUUID(),
      rows: captured.review.rows.filter((row) => row.listingId !== listingId),
    };
    this.reviews.delete(captured.review.id);
    captured.calculated.delete(draft.listingId);
    this.reviews.set(review.id, {
      review,
      drafts: captured.drafts,
      calculated: captured.calculated,
    });
    return { review, snapshot: this.snapshot() };
  }

  publicationProgress(reviewId: string): InventoryPublishProgress | null {
    const progress = this.reviews.get(reviewId)?.publishing;
    return progress ? { ...progress } : null;
  }

  async publish(
    reviewId: unknown,
    keepBackOverrides: unknown = [],
  ): Promise<InventoryPublishResult> {
    if (!this.marketplaces)
      throw new InputError('Inventory publishing is unavailable in this runtime.', 409);
    const captured = this.capturedReview(reviewId);
    const confirmed = new Set(Array.isArray(keepBackOverrides) ? keepBackOverrides : []);
    // Keep the total stable even if another tab replaces a draft during publication.
    const eligible = new Set(
      captured.review.rows
        .filter(
          (row) =>
            !row.problem &&
            captured.drafts.has(row.listingId) &&
            (!row.keepBackWarning || confirmed.has(row.listingId)),
        )
        .map((row) => row.listingId),
    );
    captured.publishing = { current: 0, total: eligible.size };
    try {
      const rows: InventoryPublishResult['rows'] = [];
      const batch = {};
      for (const row of captured.review.rows) {
        if (eligible.has(row.listingId)) captured.publishing.current++;
        const draft = captured.drafts.get(row.listingId);
        let problem = row.problem;
        if (!problem && row.keepBackWarning && !confirmed.has(row.listingId))
          problem = 'Confirm the keep-back warning for this listing before publishing.';
        if (!draft || problem) {
          rows.push({
            listingId: row.listingId,
            sku: row.sku,
            status: 'blocked',
            message: problem ?? 'The reviewed proposal changed. Open a fresh review.',
          });
          continue;
        }
        rows.push(
          await this.marketplaces.publishInventory(
            {
              companyId: captured.review.companyId,
              listingId: row.listingId,
              itemVersion: draft.itemVersion,
              listingVersion: draft.listingVersion,
              draft,
              calculatedReview: captured.calculated.get(row.listingId),
              ...(row.keepBackWarning && {
                keepBackConfirmation: {
                  reviewKey: row.keepBackWarning.reviewKey,
                  quantity: draft.quantity,
                },
              }),
            },
            batch,
            () => {
              if (captured.drafts.get(row.listingId) !== draft)
                throw new InputError('The reviewed proposal changed. Open a fresh review.', 409);
            },
          ),
        );
      }
      return { rows };
    } finally {
      this.reviews.delete(captured.review.id);
    }
  }

  private needsCatalogueRefresh(accountId: string, accounts: MarketplaceAccountRecord[]): boolean {
    return (
      this.marketplaces?.catalogVerified(accountId) === false ||
      accounts.some((row) => row.id === accountId && row.lastRefreshFailed)
    );
  }

  private saveMapping(input: Record<string, unknown>): string | undefined {
    let newStockSourceCompany: string | undefined;
    this.store.updateMapping(input.listingId, (market, state, baselines) => {
      const listing = state.listings.find((row) => row.id === input.listingId);
      const item = state.items.find((row) => row.id === input.itemId);
      if (!listing || !item || (listing.itemId && listing.itemId !== item.id))
        throw new InputError(
          'Choose an existing unmapped listing or its currently mapped Tally item.',
        );
      if (input.confirmPackEvidence !== true)
        throw new InputError('Verified pack evidence is required.');
      const editing = listing.itemId !== null;
      const editingBillingMapping = editing && billingOnlyMapping(listing) && !input.orderSource;
      const billingOnly = input.sourceScope === null;
      const startingStockUse = editingBillingMapping && input.sourceScope === 'company';
      if (
        startingStockUse &&
        (input.confirmTrackedOrderPack !== true || input.expectedUnit !== item.unit)
      )
        throw new InputError(
          'Reopen the listing mapping and confirm the stock source and Set of for earlier orders at this pickup.',
          409,
        );
      if (
        startingStockUse &&
        input.expectedStockTrackingFrom !==
          (this.store.readInventoryReservationScope(item.companyId)?.from ?? null)
      )
        throw new InputError(
          'The tracking date changed. Reopen the listing mapping to confirm the orders to recheck.',
          409,
        );
      if (
        input.tyreAdvertise100 !== undefined &&
        (typeof input.tyreAdvertise100 !== 'boolean' ||
          (input.tyreAdvertise100 && (billingOnly || !input.packSource)))
      )
        throw new InputError('Choose the 100-set advertising option on a stock-supplying mapping.');
      if (
        billingOnly &&
        ((!input.orderSource && !editingBillingMapping) ||
          input.keepPaused !== true ||
          !input.packSource ||
          input.expectedUnit !== item.unit)
      )
        throw new InputError('Confirm the order, Tally item and Set of for billing.');
      if (
        input.keepPaused !== undefined &&
        (typeof input.keepPaused !== 'boolean' ||
          (editing && listing.location && !editingBillingMapping))
      )
        throw new InputError('Choose the pause setting when confirming a new stock source.');
      if (input.orderSource !== undefined) {
        const location = listing.location || input.pickupLocation;
        const remoteId = verifyOrderMapping(
          market,
          listing,
          item.companyId,
          location,
          input.orderSource,
        );
        const { orderItemId } = input.orderSource as { orderItemId?: unknown };
        if (orderItemId !== undefined || billingOnly) {
          const from = this.store.readBillingTrackingStart(item.companyId);
          if (!from || typeof orderItemId !== 'string' || !orderItemId)
            throw new InputError('Refresh tracked orders and choose the listing again.', 409);
          const saved = this.store.readBillingOrders(
            item.companyId,
            listing.accountId,
            from,
            new Date().toISOString(),
            orderItemId,
          );
          const baseline = baselines.find((entry) => entry.coverage.companyId === item.companyId);
          const stock = baseline?.coverage;
          const receipt = stock?.orders.find(
            (entry) =>
              entry.accountId === listing.accountId &&
              entry.order.orderItemId === orderItemId &&
              trackedSince(entry.order, from),
          );
          const orders = [
            ...saved.map((entry) => entry.order),
            ...(receipt ? [receipt.order] : []),
          ];
          if (
            !orders.length ||
            orders.some(
              (o) =>
                !(billingOnly ? canMapOrderForBilling(o) : isVerifiedSale(o)) ||
                o.sku !== listing.sku ||
                o.listingId !== remoteId ||
                o.locationId !== location,
            )
          )
            throw new InputError(
              'The tracked sale or its listing changed. Refresh tracked orders.',
              409,
            );
          if (
            !billingOnly &&
            (!baseline?.current ||
              !stock ||
              orders.some((o) => !trackedSince(o, stock.from)) ||
              saved.some((entry) => entry.group !== 'standard' && entry.group !== 'selfShip') ||
              coverageIssue(stock, stock.signature, Date.now()))
          )
            throw new InputError(
              'The stock tracking setup changed. Refresh tracked orders before mapping.',
              409,
            );
        }
        if (billingOnly) listing.skuMappingId = remoteId;
      } else if (editingBillingMapping) {
        verifyOrderMapping(
          market,
          listing,
          item.companyId,
          listing.location,
          {
            companyId: item.companyId,
            accountId: listing.accountId,
            listingId: listing.skuMappingId,
            locationId: listing.location,
          },
          true,
        );
        if (startingStockUse) newStockSourceCompany = item.companyId;
      }
      if (startingStockUse && typeof input.keepPaused === 'boolean') {
        listing.paused = input.keepPaused;
      } else if (input.keepPaused === true) listing.paused = true;
      let pickupChanged = false;
      if (!listing.location || input.pickupLocation !== undefined) {
        const remote = market.listings.find(
          (row) =>
            row.id === listing.skuMappingId &&
            row.accountId === listing.accountId &&
            row.sku === listing.sku,
        );
        if (
          listing.location ||
          !remote?.observedAt ||
          input.packSource === undefined ||
          typeof input.pickupLocation !== 'string'
        )
          throw new InputError('Refresh the imported listing and review its pickup location.', 409);
        const choice = input.pickupLocation;
        if (choice) {
          if (!pickupChoices(market.listings, remote).includes(choice))
            throw new InputError('Choose a current pickup location for this seller.', 409);
          const other = state.listings.find(
            (row) =>
              row.accountId === listing.accountId &&
              row.sku === listing.sku &&
              row.location === choice,
          );
          if (other) {
            if (
              other.itemId ||
              other.paused ||
              other.policy !== 'auto' ||
              other.remaining !== null ||
              state.proposals.some((p) => p.listingId === other.id)
            )
              throw new InputError(
                'This pickup location already has a mapping or stock policy.',
                409,
              );
            state.listings = state.listings.filter((row) => row !== other);
          }
          listing.location = choice;
          const location = remote.locations.find((loc) => loc.id === choice);
          listing.observed = location?.quantity ?? null;
          listing.observedAt = location ? remote.observedAt : null;
          pickupChanged = true;
        }
      }
      if (input.packSource !== undefined) {
        if (input.expectedUnit !== undefined && input.expectedUnit !== item.unit)
          throw new InputError(
            'The Tally base unit changed. Review the units per sale again.',
            409,
          );
        if (listing.version !== input.listingVersion)
          throw new InputError(
            'This listing changed. Reopen its Set of choice and confirm the latest values.',
            409,
          );
        if (input.packSource !== 'packages' && input.packSource !== 'manual')
          throw new InputError('Choose a valid Set of source.');
        if (
          (input.sourceScope !== 'company' && input.sourceScope !== null) ||
          typeof input.tyreFloor !== 'boolean'
        )
          throw new InputError(
            'Confirm the company stock source and the advertising rule for this location.',
          );
        const size = requireWholeNumber(input.packSize, 'Set of', 1, Number.MAX_SAFE_INTEGER);
        // Reopening and saving an unchanged mapping is not a stock change. A sale
        // on Flipkart may still be waiting to reach Tally.
        const sameConversion =
          editing &&
          !pickupChanged &&
          listing.verified &&
          listing.packSource === input.packSource &&
          listing.packSize === size &&
          listing.sourceScope === input.sourceScope;
        // A saved observation is valid only for the conversion it confirmed.
        // Switching to a custom size also retires it as a future suggestion.
        if (
          !sameConversion &&
          state.mode === 'live' &&
          this.needsCatalogueRefresh(listing.accountId, market.accounts)
        )
          listing.packageAvailable = false;
        if (
          input.packSource === 'packages' &&
          (!listing.packageAvailable || size !== listing.packageCount)
        )
          throw new InputError('Refresh the reported package count before using it.', 409);
        const tyreAdvertise100 =
          !billingOnly &&
          (input.tyreAdvertise100 ?? (editing && listing.tyreAdvertise100 === true));
        if (
          sameConversion &&
          listing.tyreFloor === input.tyreFloor &&
          (listing.tyreAdvertise100 ?? false) === tyreAdvertise100
        )
          return;
        listing.packSource = input.packSource;
        delete listing.fallbackSyncQuantity;
        listing.packSize = size;
        if (!sameConversion) listing.packConfirmedAt = new Date().toISOString();
        const units = `${size} Tally ${size === 1 ? 'unit' : 'units'} per sale`;
        listing.packEvidence =
          input.packSource === 'packages'
            ? `Confirmed ${units} using the reported package count.`
            : `Seller confirmed ${units}.`;
        listing.verified = true;
        listing.sourceScope = input.sourceScope;
        listing.tyreFloor = input.tyreFloor;
        listing.tyreAdvertise100 = tyreAdvertise100;
        listing.syncPendingItemVersion =
          !listing.paused &&
          state.companies.some((company) => company.id === item.companyId && company.automation)
            ? item.version
            : null;
      } else if (editing || !listing.verified || !listing.packSize) {
        throw new InputError(
          editing
            ? 'This listing is already mapped. Choose Set of to edit it.'
            : 'Verified pack evidence is required.',
        );
      }
      listing.itemId = item.id;
      listing.orderSyncPending = null;
      listing.version++;
      recordActivity(
        state,
        editing ? 'mapping-updated' : 'mapping-added',
        `${listing.sku} mapped to ${item.name}. Set of ${listing.packSize}.`,
        { companyId: item.companyId, listingId: listing.id },
      );
    });
    return newStockSourceCompany;
  }

  private wakeAfterMapping(companyId?: string) {
    this.draftPolling.wake();
    if (companyId && this.unsubscribeOrders) {
      this.pendingOrderWakes.set(companyId, undefined);
      this.wakeForOrders();
    }
  }

  mapping(input: Record<string, unknown>): Snapshot {
    this.wakeAfterMapping(this.saveMapping(input));
    return this.snapshot();
  }

  async mapAndCalculate(input: Record<string, unknown>): Promise<Snapshot> {
    const newStockSourceCompany = this.saveMapping(input);
    const state = this.store.read();
    const listing = state.listings.find((row) => row.id === input.listingId);
    const item = state.items.find((row) => row.id === listing?.itemId);
    try {
      if (listing?.orderProposalPending && item)
        await this.refreshListingDrafts(state, item.companyId, [listing], this.draftClock());
    } finally {
      this.wakeAfterMapping(newStockSourceCompany);
    }
    return this.snapshot();
  }

  remove(
    companyId: unknown,
    listingId: unknown,
    leaveRemoteStock: unknown,
    listingVersion?: unknown,
  ): Snapshot {
    if (leaveRemoteStock !== true)
      throw new InputError(
        'Zero-and-verify removal needs a connected publishing integration. Choose explicitly to leave remote stock unchanged.',
      );
    this.store.updateMapping(listingId, (market, state) => {
      const listing = requireListings(state, companyId, [listingId])[0];
      if (listingVersion !== undefined && listing.version !== listingVersion)
        throw new InputError(
          'The listing changed. Reopen the current mapping before removing it.',
          409,
        );
      listing.itemId = null;
      delete listing.fallbackSyncQuantity;
      delete listing.proposalIssue;
      delete listing.orderProposalPending;
      listing.orderSyncPending = null;
      listing.syncPendingItemVersion = null;
      listing.tyreAdvertise100 = false;
      if (listing.packSource) {
        // A saved count belongs to the confirmed mapping until a fresh import.
        if (state.mode === 'live' && this.needsCatalogueRefresh(listing.accountId, market.accounts))
          listing.packageAvailable = false;
        listing.packSource = null;
        listing.packSize = null;
        listing.packConfirmedAt = null;
        listing.packEvidence = 'Confirm Set of for the next Tally item.';
        listing.verified = false;
        listing.sourceScope = null;
        listing.tyreFloor = false;
      }
      listing.version++;
      state.proposals = state.proposals.filter((row) => row.listingId !== listing.id);
      recordActivity(
        state,
        'mapping-removed',
        `${listing.sku} unlinked. Remote stock was left unchanged.`,
        { companyId: String(companyId), listingId: listing.id },
      );
    });
    return this.snapshot();
  }

  changeSettings(changes: unknown): Snapshot {
    const current = this.store.read().settings;
    if (
      !changes ||
      typeof changes !== 'object' ||
      Array.isArray(changes) ||
      !Object.keys(changes).length ||
      Object.keys(changes).some((key) => !Object.hasOwn(current, key))
    )
      throw new InputError('Choose at least one valid setting to change.');
    return this.settings({ ...current, ...changes });
  }

  tallySourceChanged() {
    this.stockRefresh.sourceChanged();
    this.inventoryVisits.clear();
    for (const listing of this.store.read().listings)
      this.marketplaces?.supersedeInventoryReview(listing.id);
  }
  settings(input: unknown): Snapshot {
    if (
      this.dependencies.hosted &&
      (!input ||
        typeof input !== 'object' ||
        !('backupFolder' in input) ||
        input.backupFolder !== this.store.read().settings.backupFolder)
    )
      throw new InputError('The provider manages the hosted backup folder.', 403);
    const { sourceChanged, intervals } = saveSettings(this.store, input);
    // An active check picks up the committed intervals when it schedules its next run.
    this.intervals = intervals;
    if (sourceChanged) this.tallySourceChanged();
    this.polling.settingsChanged();
    this.catalogPolling.settingsChanged();
    this.orderPolling.settingsChanged();
    this.billingPolling.settingsChanged();
    return this.snapshot();
  }

  private pendingBackup?: ReturnType<typeof createBackup>;

  backup() {
    if (this.pendingBackup) throw new InputError('A backup is already running.', 409);
    this.pendingBackup = createBackup(this.store).finally(() => {
      this.pendingBackup = undefined;
    });
    return this.pendingBackup;
  }

  async discoverCompanies(): Promise<Snapshot> {
    await this.polling.runScoped(async () => {
      await this.stockRefresh.run(undefined, 'discovery');
    });
    return this.snapshot();
  }

  async refreshStockForBillMatch(companyId: string): Promise<boolean> {
    let verified = false;
    await this.polling.runScoped(async () => {
      verified = await this.stockRefresh.run(companyId);
    });
    return verified;
  }

  async refresh(companyId?: unknown): Promise<Snapshot> {
    const selectedCompany =
      companyId === undefined ? undefined : requireCompany(this.snapshot(), companyId);
    return this.trackRefresh(
      this.polling
        .runNow(() => this.stockRefresh.run(selectedCompany?.id))
        .then(async () => {
          if (this.marketplaces) await this.syncPending(selectedCompany?.id, 'full-refresh');
          return this.snapshot();
        }),
    );
  }

  async refreshInventory(
    companyId?: unknown,
    accountId?: unknown,
    options: { background?: boolean } = {},
  ): Promise<InventoryRefreshResult> {
    const state = this.snapshot();
    // Before the first company is discovered, Refresh can read Tally without operating on
    // another company's reservations or queued updates.
    const company =
      companyId === undefined && !state.companies.length
        ? undefined
        : requireCompany(state, companyId);
    const accounts = new Set(
      company
        ? stockConfiguration(
            state,
            this.store.readMarketplace(),
            this.store.readBilling(),
            company.id,
          ).accounts
        : [],
    );
    if (accountId !== undefined) {
      const account = state.accounts.find((row) => row.id === accountId);
      if (!account) throw new InputError('Select a valid seller account.');
      accounts.add(account.id);
    }
    const scope = JSON.stringify([company?.id, accountId]);
    return this.trackRefresh(
      this.refreshInventorySources(company?.id, accounts, options.background ? scope : undefined),
    );
  }

  private async trackRefresh<T>(run: Promise<T>): Promise<T> {
    this.inventoryRefreshes.add(run);
    try {
      return await run;
    } finally {
      this.inventoryRefreshes.delete(run);
    }
  }

  private async refreshInventorySources(
    companyId: string | undefined,
    accounts: ReadonlySet<string>,
    scope?: string,
  ): Promise<InventoryRefreshResult> {
    const stock = { message: '', partial: false };
    await this.polling.runScoped(async () => {
      stock.partial = !(await this.stockRefresh.run(companyId));
      stock.message = this.store.readStockWithoutActivity().connection.message;
    });
    if (scope === undefined || !this.marketplaces) {
      const report = await this.refreshMarketplaceSources(companyId, accounts);
      return {
        ...this.snapshot(),
        refresh: {
          message: stock.message + ' ' + report.message,
          partial: stock.partial || report.partial,
        },
      };
    }

    const job =
      this.refreshImports.get(scope) ?? this.startMarketplaceRefresh(scope, companyId, accounts);
    return { ...this.snapshot(), refresh: { ...stock, backgroundId: job.id } };
  }

  private startMarketplaceRefresh(
    scope: string,
    companyId: string | undefined,
    accounts: ReadonlySet<string>,
  ) {
    const progress: InventoryRefreshProgress = {
      id: randomUUID(),
      pending: true,
      message: 'Refreshing Flipkart listings…',
      partial: false,
    };
    this.refreshImports.set(scope, progress);
    this.activeRefreshes.add(progress);
    const run = this.refreshMarketplaceSources(companyId, accounts, { scope, progress })
      .then((report) => {
        Object.assign(progress, report);
      })
      .catch((error) => {
        this.diagnostics.error('inventory-refresh', error);
        progress.message = 'Flipkart refresh failed. Check Diagnostics and retry.';
        progress.partial = true;
      })
      .finally(() => {
        progress.pending = false;
        if (this.refreshImports.get(scope) === progress) this.refreshImports.delete(scope);
        this.activeRefreshes.delete(progress);
        // Other tabs may start another refresh before the original tab's next state poll.
        this.recentRefreshes.unshift(progress);
        this.recentRefreshes.length = Math.min(this.recentRefreshes.length, 32);
      });
    void this.trackRefresh(run);
    return progress;
  }

  private async refreshMarketplaceSources(
    companyId: string | undefined,
    accounts: ReadonlySet<string>,
    job?: { scope: string; progress: InventoryRefreshProgress },
  ) {
    const messages: string[] = [];
    let partial = false;
    const marketplaces = this.marketplaces;
    const started = Date.now();
    const catalogues = marketplaces ? await marketplaces.refreshInventoryCatalogues(accounts) : [];
    this.logSlowPhase('inventory-catalogue', started, catalogues.length);
    if (!marketplaces) {
      messages.push('Marketplace checks are unavailable.');
      partial = true;
    } else if (!catalogues.length) {
      messages.push('No participating sellers to refresh.');
    } else {
      const refreshed = catalogues.filter((row) => row.status === 'refreshed');
      const failed = catalogues.filter((row) => row.status === 'failed');
      const skipped = catalogues.filter((row) => row.status === 'skipped');
      if (refreshed.length)
        messages.push(`Refreshed listings for ${refreshed.map((row) => row.name).join(', ')}.`);
      if (failed.length)
        messages.push(
          `Could not refresh listings for ${failed.map((row) => row.name).join(', ')}.`,
        );
      if (skipped.length)
        messages.push(
          `Skipped listings for ${skipped.map((row) => row.name).join(', ')}. Check the seller connection.`,
        );
      partial = failed.length > 0 || skipped.length > 0;
    }
    if (companyId && marketplaces) {
      if (job) job.progress.message = 'Waiting to check Flipkart orders and pending stock updates…';
      await this.orderPolling.runScoped(async () => {
        // Once publication starts, a newer Tally balance needs its own pass.
        if (job) {
          this.refreshImports.delete(job.scope);
          job.progress.message = 'Checking Flipkart orders and pending stock updates…';
        }
        const pass = await this.syncPending(companyId, 'inventory-refresh');
        const report = describeStockPass(pass, this.store);
        messages.push(report.message);
        if (report.partial) partial = true;
      });
    }
    return { message: messages.join(' '), partial };
  }

  // A slow publication can span many reads. Build one follow-up from the latest
  // versions after confirmation, never replay a captured list of quantities.
  private requestTallySync() {
    if (!this.marketplaces || !this.unsubscribeOrders) return;
    this.tallySyncRequested = true;
    if (this.tallySync) return;
    this.tallySync = Promise.resolve()
      .then(async () => {
        while (this.tallySyncRequested) {
          this.tallySyncRequested = false;
          try {
            await this.syncPending(undefined, 'tally-poll');
          } catch (error) {
            this.diagnostics.error('tally-stock-sync', error);
          }
        }
      })
      .finally(() => {
        this.tallySync = undefined;
        if (this.tallySyncRequested) this.requestTallySync();
      });
  }

  private logSlowPhase(operation: string, started: number, count: number) {
    const elapsed = Date.now() - started;
    if (elapsed >= 10_000)
      this.diagnostics.write(operation, `Elapsed ${elapsed} ms, count ${count}`, 'warning');
  }

  private async checkScheduledBills(): Promise<boolean> {
    // Share reads among billing peers only. Stock needs its own cutoff and a voucher
    // read between its two balance checks before it can release a reservation.
    const batch = new ScheduledOrderReadBatch();
    // A billing-only seller can have a confirmed rule and tracking date without stock coverage.
    for (const { companyId, accountId } of this.store.readBilling().rules) {
      if (!this.store.readBillingTrackingStart(companyId)) continue;
      try {
        await this.marketplaces?.billingCommand(
          '/api/billing/tracked-refresh',
          { companyId, accountId },
          batch,
        );
      } catch (error) {
        this.diagnostics.error('tracked-billing', error);
      }
    }
    return true;
  }

  private async syncPending(
    companyId: string | undefined,
    trigger: 'full-refresh' | 'inventory-refresh' | 'tally-poll' | 'order-poll' | 'sale',
    batch = {},
  ): Promise<StockPass> {
    const checkOrders = trigger !== 'tally-poll' && trigger !== 'sale';
    const pass: StockPass = {
      tallyPoll: trigger === 'tally-poll',
      phase: checkOrders ? 'zero stock' : 'pending stock',
      ordersChecked: 0,
      orderFailures: 0,
      reservationIssues: [],
      blockedItems: new Map(),
      updates: new Map(),
      refusedVersions: new Map(),
      warnings: new Map(),
    };
    if (!this.marketplaces) return pass;
    this.publishingBatches.add(batch);
    const started = Date.now();
    const id = randomUUID();
    const report = (status: string) =>
      this.diagnostics.write(
        'stock-sync',
        `${trigger} ${status} after ${Date.now() - started} ms, phase ${pass.phase}, ${pass.updates.size} listings processed`,
        'warning',
        id,
      );
    const slow = setTimeout(() => report('still running'), 10_000);
    slow.unref();
    try {
      await this.runStockPass(companyId, checkOrders, batch, pass);
      return pass;
    } finally {
      clearTimeout(slow);
      this.publishingBatches.delete(batch);
      for (const [key, owner] of this.plannedUpdates)
        if (owner === pass) this.plannedUpdates.delete(key);
      if (Date.now() - started >= 10_000) report('ended');
      this.recordSyncWarnings(pass);
    }
  }

  private async runStockPass(
    companyId: string | undefined,
    checkOrders: boolean,
    batch: object,
    pass: StockPass,
  ) {
    if (!this.marketplaces) return;
    if (checkOrders) {
      // Known zero quantities can proceed before reading order history.
      await this.publishPending(companyId, batch, pass, true);
      pass.phase = 'reservations';
      const state = this.store.readStockWithoutActivity();
      for (const company of state.companies) {
        if (companyId && companyId !== company.id) continue;
        const coverage = this.store.readInventoryReservationScope(company.id);
        if (!coverage) continue;
        const key = 'orders:' + company.id;
        try {
          const scan = this.checkCompanyReservations(
            company.id,
            reservationScopeKey(company.id, coverage),
            batch,
          );
          const issue = await scan.pending;
          for (const [id, reason] of scan.blockedItems) pass.blockedItems.set(id, reason);
          if (issue) pass.reservationIssues.push(issue);
          pass.ordersChecked++;
          this.marketplaces.blockedSyncReasons.delete(key);
        } catch (error) {
          const reason =
            error instanceof InputError ? error.message : 'Check the seller connection and retry.';
          pass.orderFailures++;
          if (this.marketplaces.blockedSyncReasons.get(key) !== reason) {
            this.marketplaces.blockedSyncReasons.set(key, reason);
            this.store.update((current) =>
              recordActivity(
                current,
                'order-sync-blocked',
                `${company.name}: shared-stock order check waiting. ${reason}`,
                { companyId: company.id, level: 'warning' },
              ),
            );
          }
        }
      }
    }
    pass.phase = 'pending stock';
    await this.publishPending(companyId, batch, pass, false);
    // A calculated Tally publication can itself discover orders for another
    // item. Pick up those destinations in this pass, without retrying failures.
    if (pass.updates.size) await this.publishPending(companyId, batch, pass, false);
  }

  private async publishPending(
    companyId: string | undefined,
    batch: object,
    pass: StockPass,
    zeroOnly: boolean,
  ): Promise<void> {
    if (!this.marketplaces) return;
    const state = this.store.readMappedStock();
    const attempted = pass.updates;
    const companies = new Map(state.companies.map((company) => [company.id, company]));
    const items = new Map(state.items.map((item) => [item.id, item]));
    const offlineRetry = offlineRetryCheck(this.store, state, (id) =>
      this.marketplaces!.catalogVerified(id),
    );
    // Every active order scan drains its company's latest pending work when it finishes.
    // Leave positive jobs for that scan without delaying a newly provable zero.
    const scanning = new Set([...this.reservationScans.values()].map((scan) => scan.companyId));
    const work = [];
    for (const listing of state.listings) {
      if (
        attempted.has(listing.id) ||
        listing.paused ||
        !listing.verified ||
        (listing.syncPendingItemVersion == null &&
          !listing.orderSyncPending &&
          listing.fallbackSyncQuantity === undefined)
      )
        continue;
      const item = listing.itemId && items.get(listing.itemId);
      if (
        !item ||
        (companyId && item.companyId !== companyId) ||
        !companies.get(item.companyId)?.automation
      )
        continue;
      // An exhausted allowance or a balance below one pack already targets zero.
      const zero =
        (listing.policy === 'limited' && listing.remaining === 0) ||
        (listing.packSize !== null &&
          item.physical !== null &&
          availableForMarketplaces(item.physical, 0, item.keepBackUnits) < listing.packSize);
      if (!zero && (zeroOnly || scanning.has(item.companyId))) continue;
      const orderOnly = listing.syncPendingItemVersion == null ? listing.orderSyncPending : null;
      const intent = {
        companyId: item.companyId,
        listingId: listing.id,
        itemVersion: listing.syncPendingItemVersion ?? item.version,
        listingVersion: listing.version,
        ...(orderOnly && { orderOnly }),
        ...(listing.syncPendingItemVersion == null &&
          !orderOnly && { fallbackRetry: listing.fallbackSyncQuantity }),
      };
      // A new sale can queue another check without changing the Tally version.
      const key = JSON.stringify([intent, item.id, listing.orderSyncPending]);
      const marker = orderOnly ?? intent.fallbackRetry;
      const retry = marker !== undefined && this.confirmedRetries.get(listing.id) === marker;
      const failedPoll =
        pass.tallyPoll && !zero && companies.get(item.companyId)?.stockIssue === 'read-failed';
      if (failedPoll && retry && offlineRetry(listing, item)) continue;
      // An order pass owns its remaining queue as well as the current request.
      // A failed Tally tick can yield only the exact same job, never a newer version or zero.
      if (failedPoll && this.plannedUpdates.has(key)) continue;
      this.plannedUpdates.set(key, pass);
      work.push({ listing, item, zero, retry, intent, key, failedPoll });
    }
    work.sort((a, b) => Number(b.zero) - Number(a.zero) || Number(a.retry) - Number(b.retry));
    const { refusedVersions, warnings } = pass;
    for (const { listing, item, zero, intent, key, failedPoll } of work) {
      if (failedPoll && this.plannedUpdates.get(key) !== pass) continue;
      const started = Date.now();
      const versionKey = JSON.stringify([item.companyId, item.id, intent.itemVersion]);
      const block = !zero && (pass.blockedItems.get(item.id) ?? refusedVersions.get(versionKey));
      let result: InventoryPublication;
      if (block) {
        // Share only this pass's refusal. Leave every pending marker for the next check.
        result = { listingId: listing.id, sku: listing.sku, status: 'blocked', message: block };
      } else {
        let pending = this.automaticUpdates.get(key);
        if (!pending) {
          pending = this.marketplaces
            .publishInventory(intent, batch)
            .finally(() => this.automaticUpdates.delete(key));
          this.automaticUpdates.set(key, pending);
        }
        result = await pending;
        // Only a shared reservation failure can skip another positive job.
        if (!zero && result.blockedReservation) refusedVersions.set(versionKey, result.message);
      }
      if (this.plannedUpdates.get(key) === pass) this.plannedUpdates.delete(key);
      attempted.set(listing.id, result);
      if (result.confirmedRetry !== undefined)
        this.confirmedRetries.set(listing.id, result.confirmedRetry);
      else this.confirmedRetries.delete(listing.id);
      this.logSlowPhase('stock-listing-sync', started, attempted.size);
      if (result.status !== 'blocked') {
        this.marketplaces.blockedSyncReasons.delete(listing.id);
        continue;
      }
      if (this.marketplaces.blockedSyncReasons.get(listing.id) === result.message) continue;
      this.marketplaces.blockedSyncReasons.set(listing.id, result.message);
      const warningKey = JSON.stringify([versionKey, result.message]);
      const warning = warnings.get(warningKey) ?? {
        companyId: item.companyId,
        name: item.name,
        reason: result.message,
        listings: [],
      };
      warning.listings.push(listing);
      warnings.set(warningKey, warning);
    }
  }

  private recordSyncWarnings({ warnings }: StockPass) {
    if (!warnings.size) return;
    const events = Array.from(warnings.values(), ({ companyId, name, reason, listings }) => {
      const single = listings.length === 1;
      const label = single ? listings[0].sku : name + ' · ' + listings.length + ' listings';
      const message =
        label +
        ': automatic stock update waiting. ' +
        reason +
        (single
          ? ''
          : ' Affected SKUs: ' + [...new Set(listings.map((row) => row.sku))].join(', '));
      return { companyId, message, ...(single && { listingId: listings[0].id }) };
    });
    this.store.update((current) => {
      for (const { message, ...context } of events)
        recordActivity(current, 'inventory-sync-blocked', message, {
          ...context,
          level: 'warning',
        });
    });
    for (const { message } of events) this.diagnostics.write('inventory-sync', message, 'warning');
  }

  private wakeForOrders() {
    if (this.orderWake || !this.unsubscribeOrders || !this.pendingOrderWakes.size) return;
    // Let the action that found the sale finish its local review/save. An
    // independent background check must never hold the caller's seller queue.
    this.orderWake = new Promise<void>((resolve) => setImmediate(resolve))
      .then(async () => {
        while (this.unsubscribeOrders && this.pendingOrderWakes.size) {
          const [id, batch] = this.pendingOrderWakes.entries().next().value!;
          this.pendingOrderWakes.delete(id);
          await this.syncPending(id, 'sale', batch);
        }
      })
      .catch((error) => this.diagnostics.error('order-sync', error))
      .finally(() => {
        this.orderWake = null;
        this.wakeForOrders();
      });
  }

  ordersPending(id: string, batch?: object) {
    if (batch && this.publishingBatches.has(batch)) return;
    this.pendingOrderWakes.set(id, batch);
    this.wakeForOrders();
  }

  start(): void {
    this.unsubscribeOrders ??= this.marketplaces?.onStockOrdersPending((id, batch) =>
      this.ordersPending(id, batch),
    );
    this.catalogPolling.start();
    this.confirmationPolling.start();
    this.orderPolling.start();
    this.billingPolling.start();
    if (this.marketplaces && this.store.mode === 'live')
      void this.catalogPolling
        .runNow()
        .catch((error) => this.diagnostics.error('catalog-refresh', error));
    this.polling.start();
    this.draftPolling.start();
    this.draftPolling.wake();
  }
  stop(): void {
    this.unsubscribeOrders?.();
    this.unsubscribeOrders = undefined;
    this.pendingOrderWakes.clear();
    this.confirmedRetries.clear();
    this.tallySyncRequested = false;
    this.polling.stop();
    this.catalogPolling.stop();
    this.confirmationPolling.stop();
    this.orderPolling.stop();
    this.billingPolling.stop();
    this.draftPolling.stop();
  }
  async idle(): Promise<void> {
    if (this.pendingBackup) await Promise.allSettled([this.pendingBackup]);
    while (this.inventoryRefreshes.size) await Promise.allSettled(this.inventoryRefreshes);
    await Promise.allSettled([...this.inventoryVisits.values()].map((visit) => visit.pending));
    await Promise.allSettled([...this.reservationScans.values()].map((scan) => scan.pending));
    await Promise.all([
      this.polling.idle(),
      this.catalogPolling.idle(),
      this.confirmationPolling.idle(),
      this.orderPolling.idle(),
      this.billingPolling.idle(),
      this.draftPolling.idle(),
    ]);
    while (this.tallySync) await this.tallySync;
    while (this.orderWake) await this.orderWake;
  }
}
