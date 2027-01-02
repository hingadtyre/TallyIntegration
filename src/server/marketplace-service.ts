import { randomUUID } from 'node:crypto';
import { reservationIssue } from '../shared/contracts.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  FlipkartListingError,
  FlipkartListingReadUnavailable,
  FlipkartListingsClient,
} from '../adapters/flipkart-listings.js';
import type {
  FlipkartConnectionStatus,
  InventoryPublishRow,
  ItemReservations,
  Listing,
  ListingStock,
  Snapshot,
} from '../shared/contracts.js';
import { checkAutomationDestination, indexAutomationCatalog } from './automation-preview.js';
import { checkCalculationStock, saveCalculation } from './inventory-calculation.js';
import { recentResumeReservations } from './saved-calculation.js';
import {
  inventoryTarget,
  readPublicationStock,
  WaitingForListingStock,
  type CalculatedReview,
  type InventoryIntent,
} from './inventory-publication.js';
import type {
  MarketplaceAccount,
  MarketplaceAccountRecord,
  MarketplaceApplyResult,
  MarketplaceListing,
  MarketplaceListingView,
  MarketplacePage,
} from '../shared/marketplace-contracts.js';
import { recordActivity } from './activity.js';
import { BillingService, type BillingSources } from './billing-service.js';
import { FlipkartBillingClient, FlipkartBillingError } from '../adapters/flipkart-billing.js';
import { saleDay } from '../domain/sale-day.js';
import {
  demoReturns,
  mergeReturns,
  observedSeller,
  returnWindow,
  saveFollowUp,
} from './seller-returns.js';
import { FlipkartConnection, FlipkartConnectionError } from './flipkart-connection.js';
import {
  cataloguesOverlap,
  expirePackageSuggestions,
  findMarketplaceListing,
  listingView,
  seedSampleMarketplace,
  updateInventoryObservations,
} from './marketplace-catalog.js';
import {
  blocksListing,
  MarketplacePublication,
  StockMappingObservationChanged,
  sameListingIdentity,
  type ListingTransport,
} from './marketplace-publication.js';
import { desiredStock, needsStockEvidence } from './proposals.js';
import {
  BillingClaimsChanged,
  BlockedReservations,
  StockAvailabilityService,
  StockCheckChanged,
  type StockEvidencePurpose,
} from './stock-availability.js';
import { BillLookupService } from './bill-lookup.js';
import { trackedBillCheckSignature, TrackedBillingService } from './tracked-billing.js';
import { stockConfiguration } from './stock-configuration.js';
import type { ScheduledOrderReadBatch } from './scheduled-order-reads.js';
import { MarketplaceStockRecovery } from './marketplace-stock-recovery.js';
import { checkManualKeepBack } from './marketplace-keep-back.js';
import type { Store } from './store.js';
import { InputError, requireText, requireWholeNumber } from './validation.js';

export type AccountConnection = Pick<
  FlipkartConnection,
  'status' | 'save' | 'connect' | 'check' | 'disconnect' | 'getAccessToken' | 'stop' | 'idle'
>;
interface MarketplaceDependencies {
  credentials?: (dir: string) => import('./flipkart-credentials.js').FlipkartCredentialStore;
  billingSources?: BillingSources;
  refreshWebsite?: (companyId: string) => Promise<void>;
  client?: ListingTransport;
  createConnection?: (accountId: string) => AccountConnection;
  legacyConnection?: AccountConnection;
}

function validateSellerCatalogue(
  account: MarketplaceAccountRecord,
  listings: MarketplaceListing[],
  data: ReturnType<Store['readMarketplace']>,
) {
  const sellers = new Set(listings.map((row) => row.sellerId));
  if (sellers.size > 1 || listings.some((row) => row.accountId !== account.id))
    throw new InputError(
      'Flipkart returned inconsistent seller identity. No listings were imported.',
      409,
    );
  const reportedSeller = listings[0]?.sellerId ?? null;
  const sellerId = reportedSeller ?? account.sellerId;
  if (account.sellerId && reportedSeller && reportedSeller !== account.sellerId)
    throw new InputError(
      'These credentials belong to a different seller. Reconnect the original seller or add a separate account.',
      409,
    );

  const bound = data.accounts.find((row) => row.id === account.id)!;
  // The standard API authenticates ownership of exact listing IDs but omits
  // seller ID. Across refreshes require at least one previously owned identity.
  // Disjoint catalogues require a new tile; shared product IDs or SKUs alone
  // are common across sellers and cannot prove continuity.
  const owned = data.listings.filter((row) => row.accountId === account.id);
  const needsOverlap = !reportedSeller || !bound.sellerId;
  if (
    needsOverlap &&
    (owned.length || bound.sellerId) &&
    listings.length &&
    !cataloguesOverlap(owned, listings)
  ) {
    throw new InputError(
      'This catalogue has no listing identities in common with this account. Check the credentials or add a separate seller account.',
      409,
    );
  }
  const incoming = new Map(listings.map((row) => [row.id, row]));
  if (
    data.listings.some((other) => {
      const row = incoming.get(other.id);
      return (
        row &&
        other.accountId !== account.id &&
        (!other.sellerId || !row.sellerId || other.sellerId === row.sellerId)
      );
    })
  ) {
    throw new InputError('This seller is already added. Use its existing account tile.', 409);
  }
  if (bound.sellerId && sellerId !== bound.sellerId)
    throw new InputError(
      'These credentials belong to a different seller. Reconnect the original seller or add a separate account.',
      409,
    );
  if (sellerId && data.accounts.some((row) => row.id !== account.id && row.sellerId === sellerId))
    throw new InputError('This seller is already added. Use its existing account tile.', 409);

  return sellerId;
}

type CatalogueImport = { account: MarketplaceAccount };
type InventoryCatalogueResult = {
  accountId: string;
  name: string;
  status: 'refreshed' | 'failed' | 'skipped';
};
interface SharedCatalogueImport<
  T extends CatalogueImport | undefined = CatalogueImport | undefined,
> {
  result: Promise<T>;
  inventoryStatus?: Promise<InventoryCatalogueResult['status']>;
}

const sampleStatus: FlipkartConnectionStatus = {
  state: 'unavailable',
  checkedAt: null,
  expiresAt: null,
  applicationIdHint: null,
  message: 'Sample account. No marketplace connection or external updates.',
};

function resetCredentialChecks(
  account: MarketplaceAccountRecord,
  status: FlipkartConnectionStatus,
) {
  account.lastRefreshedAt = null;
  delete account.lastRefreshFailed;
  account.connectionCheckedAt = status.checkedAt;
  delete account.connectionCheckFailed;
}

/** Automatic refreshes can outlast the background confirmation of an accepted write. */
export type InventoryPublication = InventoryPublishRow & {
  pendingChangeId?: string;
  blockedReservation?: boolean;
  /** The sale receipt or full-sync target actually checked with saved inputs. */
  confirmedRetry?: string | number;
};

/** Account commands serialize credentials, imports and writes within each seller account. */
export class MarketplaceService {
  readonly blockedSyncReasons = new Map<string, string>();
  private readonly connections = new Map<string, AccountConnection>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly pendingDirectEdits = new Map<string, Promise<MarketplaceApplyResult>>();
  private readonly inventoryReads = new Map<string, Promise<Record<string, ItemReservations>>>();
  private readonly catalogueImports = new Map<string, SharedCatalogueImport>();
  private readonly verifiedAccounts = new Set<string>();
  private readonly verificationRevision = new Map<string, number>();
  private readonly verifiedImportErrors = new Map<string, string>();
  private readonly client: ListingTransport;
  private readonly publisher: MarketplacePublication;
  private readonly sellerDecisions = new Map<string, number>();
  private readonly billing: BillingService;
  private readonly availability: StockAvailabilityService;
  private readonly billLookup: BillLookupService;
  private readonly trackedBilling: TrackedBillingService;
  private readonly trackedRefreshes = new Map<
    string,
    {
      result: Promise<unknown>;
      queue: Promise<unknown> | undefined;
      revision: number | undefined;
      manual: boolean;
    }
  >();
  private readonly orderListeners = new Set<(companyId: string, batch?: object) => void>();
  private readonly recovery: MarketplaceStockRecovery;
  private readonly stockRechecks = new Map<string, { due: number; delay: number }>();
  private stopped = false;
  private readonly mode: 'live' | 'demo';

  constructor(
    private readonly store: Store,
    private readonly dataDirectory: string,
    private readonly dependencies: MarketplaceDependencies = {},
  ) {
    this.mode = store.read().mode;
    this.client = dependencies.client ?? new FlipkartListingsClient();
    this.publisher = new MarketplacePublication(store, this.client, (companyId, itemId) => {
      // A seller may need to correct stock while the current order scan is stalled.
      // Require the unknown-availability override instead of queuing behind that scan.
      if (this.pending.has('stock-evidence:' + companyId))
        throw new InputError('An order check is already running.', 409);
      return this.availableStock(companyId, itemId, undefined, 'preview');
    });
    this.billing = new BillingService(store, dependencies.billingSources);
    const billingAccess = async (id: string) => {
      const verify = this.sellerGuard(id);
      const token = await this.verifiedToken(id);
      verify();
      return { token, verify, revision: this.verificationRevision.get(id) };
    };
    this.availability = new StockAvailabilityService(
      store,
      dependencies.billingSources,
      billingAccess,
      (companyId, batch) => {
        for (const listener of this.orderListeners) listener(companyId, batch);
      },
      dependencies.refreshWebsite,
    );
    if (dependencies.legacyConnection)
      this.connections.set('flipkart-primary', dependencies.legacyConnection);
    this.trackedBilling = new TrackedBillingService(
      store,
      dependencies.billingSources,
      billingAccess,
      this.availability,
    );
    this.billLookup = new BillLookupService(
      store,
      this.availability,
      this.billing,
      this.trackedBilling,
    );
    this.recovery = new MarketplaceStockRecovery(
      store,
      this.client,
      this.publisher,
      (companyId, itemId) => this.availableStock(companyId, itemId, undefined, 'recovery'),
    );
    store.updateMarketplace((data, state) => {
      seedSampleMarketplace(data, state);
      if (this.mode === 'live') expirePackageSuggestions(state);
      for (const change of data.changes) {
        if (['pending', 'sending', 'checking'].includes(change.state)) {
          change.state = 'uncertain';
          change.message =
            change.edit.kind !== 'stock'
              ? 'Stockbridge restarted before confirming this update. Refresh the account and check result.'
              : change.stockRequestFinality === 'not-sent'
                ? 'Stockbridge restarted before sending this stock update. Review current stock to resolve it.'
                : change.stockRequestFinality === 'completed'
                  ? 'Flipkart accepted the stock update. Stockbridge will recheck the quantity after seller verification.'
                  : 'Stockbridge restarted before recording the submission outcome. The request could still take effect. Contact seller support.';
          change.updatedAt = new Date().toISOString();
        }
      }
    });
  }

  private serial<T>(
    accountId: string,
    operation: (isLatest: () => boolean) => Promise<T>,
  ): Promise<T> {
    // A refresh requested after a credential change or stock edit must read after that command.
    this.catalogueImports.delete(accountId);
    const run: Promise<T> = (this.pending.get(accountId) ?? Promise.resolve()).then(() => {
      if (this.stopped)
        throw new InputError('Stockbridge is stopping. Try again after restarting.', 503);
      return operation(() => this.pending.get(accountId) === settled);
    });
    const settled = run.catch(() => undefined);
    this.pending.set(accountId, settled);
    if (accountId.startsWith('stock-evidence:')) {
      const clear = () => {
        if (this.pending.get(accountId) === settled) this.pending.delete(accountId);
      };
      void run.then(clear, clear);
    }
    return run;
  }

  private account(id: unknown): MarketplaceAccountRecord {
    const account = this.store.readMarketplaceCatalogue().accounts.find((row) => row.id === id);
    if (!account) throw new InputError('Choose an added marketplace account.', 404);
    return account;
  }

  private connection(id: string): AccountConnection {
    if (!this.connections.has(id)) {
      if (this.dependencies.createConnection)
        this.connections.set(id, this.dependencies.createConnection(id));
      else {
        // IDs are generated locally, never taken from an unvalidated filesystem path.
        if (!/^[a-zA-Z0-9-]{1,80}$/.test(id))
          throw new InputError('Invalid account identity.', 409);
        const directory =
          id === 'flipkart-primary'
            ? this.dataDirectory
            : join(this.dataDirectory, 'marketplace-credentials', id);
        mkdirSync(directory, { recursive: true });
        this.connections.set(
          id,
          new FlipkartConnection(directory, this.mode, {
            credentialStore: this.dependencies.credentials?.(directory),
            onChecked: (at, failed) => this.store.recordConnectionCheck(id, at, failed),
          }),
        );
      }
    }
    return this.connections.get(id)!;
  }

  private async publicAccount(
    account: MarketplaceAccountRecord,
    counts = this.mappingCounts(),
  ): Promise<MarketplaceAccount> {
    const connection =
      this.mode === 'demo' ? { ...sampleStatus } : await this.connection(account.id).status();
    const catalogOwnershipVerified = this.verifiedAccounts.has(account.id);
    if (connection.state === 'verified' && catalogOwnershipVerified)
      connection.message = account.sellerId
        ? 'API access and seller identity verified. Listings are available in this account.'
        : 'API access and listing ownership verified. Flipkart did not supply a seller ID.';
    return {
      ...account,
      ...(counts.get(account.id) ?? { mapped: 0, total: 0 }),
      marketplace: 'flipkart',
      catalogOwnershipVerified,
      ...(this.verifiedImportErrors.has(account.id) && {
        catalogImportError: this.verifiedImportErrors.get(account.id)!,
      }),
      connection: {
        ...connection,
        checkedAt: connection.checkedAt ?? account.connectionCheckedAt ?? null,
      },
    };
  }

  /** Existing protected credentials are adopted without moving or re-encrypting their file. */
  private async adoptLegacyAccount(): Promise<void> {
    if (
      this.mode !== 'live' ||
      this.store.readMarketplace().accounts.some((row) => row.id === 'flipkart-primary')
    )
      return;
    const oldStatus = await this.connection('flipkart-primary').status();
    if (!oldStatus.applicationIdHint) return;
    this.store.updateMarketplace((data, state) => {
      const existing = state.accounts.find((row) => row.id === 'flipkart-primary');
      const account = existing ?? {
        id: 'flipkart-primary',
        name: 'Flipkart seller',
        marketplace: 'flipkart' as const,
        status: 'not-connected' as const,
      };
      if (!existing) state.accounts.push(account);
      if (!data.accounts.some((row) => row.id === account.id))
        data.accounts.push({
          id: account.id,
          name: account.name,
          sellerId: null,
          lastRefreshedAt: null,
          connectionCheckedAt: oldStatus.checkedAt,
        });
    });
  }

  async initialize(): Promise<void> {
    return this.serial('account-directory', () => this.adoptLegacyAccount());
  }

  private mappingCounts(market = this.store.readMarketplace()) {
    // One offer may have multiple mapped pickups. Count each catalogue listing once.
    const skus = new Map<string, Set<string>>();
    for (const row of this.store.read().listings) {
      if (row.itemId === null) continue;
      const mapped = skus.get(row.accountId) ?? new Set<string>();
      mapped.add(row.sku);
      skus.set(row.accountId, mapped);
    }
    const counts = new Map<string, { mapped: number; total: number }>();
    for (const listing of market.listings) {
      const count = counts.get(listing.accountId) ?? { mapped: 0, total: 0 };
      count.total++;
      if (skus.get(listing.accountId)?.has(listing.sku)) count.mapped++;
      counts.set(listing.accountId, count);
    }
    return counts;
  }

  async accounts(savedOnly = false): Promise<{ accounts: MarketplaceAccount[] }> {
    return this.serial('account-directory', async () => {
      if (!savedOnly) await this.adoptLegacyAccount();
      const market = this.store.readMarketplace();
      const counts = this.mappingCounts(market);
      return {
        accounts: await Promise.all(
          market.accounts.map((account) => this.publicAccount(account, counts)),
        ),
      };
    });
  }

  async add(input: Record<string, unknown>): Promise<MarketplaceAccount> {
    const added = await this.serial('account-directory', async () => {
      if (input.marketplace !== 'flipkart')
        throw new InputError('Flipkart is the supported marketplace.');
      const name = requireText(input.name, 'Account name').trim();
      if (!name || name.length > 100)
        throw new InputError('Use an account name of 1 to 100 characters.');
      if (typeof input.verify !== 'boolean')
        throw new InputError('Choose whether to verify the credentials now.');
      const id = randomUUID();
      let connectionCheckedAt: string | null = null;
      if (this.mode === 'live') {
        const connection = this.connection(id);
        const credentials = {
          applicationId: input.applicationId,
          applicationSecret: input.applicationSecret,
        };
        if (input.verify) connectionCheckedAt = (await connection.connect(credentials)).checkedAt;
        else await connection.save(credentials);
      }
      const account: MarketplaceAccountRecord = {
        id,
        name,
        sellerId: this.mode === 'demo' ? `sample-${id}` : null,
        lastRefreshedAt: null,
        connectionCheckedAt,
      };
      try {
        this.store.updateMarketplace((data, state) => {
          data.accounts.push(account);
          state.accounts.push({
            id,
            name,
            marketplace: 'flipkart',
            status: this.mode === 'demo' ? 'demo' : 'not-connected',
          });
          recordActivity(
            state,
            'marketplace-account-added',
            `${name}: account added. Refresh listings to verify seller identity.`,
          );
          if (this.mode === 'demo') {
            const sample = data.listings[0];
            if (sample) {
              const listing = {
                ...structuredClone(sample),
                id: `sample-${id}`,
                accountId: id,
                sellerId: `sample-${id}`,
                version: 1,
                observedAt: new Date().toISOString(),
              };
              data.listings.push(listing);
              updateInventoryObservations(state, listing);
              account.lastRefreshedAt = listing.observedAt;
            }
          }
        });
      } catch (error) {
        if (this.mode === 'live') await this.connection(id).disconnect();
        throw error;
      }
      return this.publicAccount(account);
    });
    if (this.mode === 'live' && input.verify === true && added.connection.state === 'verified')
      return this.serial(added.id, (isLatest) => this.importVerifiedAccount(added.id, isLatest));
    return added;
  }

  invalidate(accountId: string): void {
    this.verifiedAccounts.delete(accountId);
    this.verificationRevision.set(accountId, (this.verificationRevision.get(accountId) ?? 0) + 1);
    this.billing.invalidate(accountId);
    this.billLookup.invalidate(accountId);
  }

  private reconnect(id: string) {
    const data = this.store.readMarketplace();
    const account = data.accounts.find((row) => row.id === id);
    if (!account || (!account.sellerId && !data.listings.some((row) => row.accountId === id)))
      return;
    const candidate: { listings?: MarketplaceListing[]; verify: (token: string) => Promise<void> } =
      {
        verify: async (token) => {
          try {
            const listings = await this.client.listListings(token, id, true);
            if (!listings.length)
              throw new InputError(
                'The catalogue is empty. Seller ownership could not be verified.',
                409,
              );
            const seller = validateSellerCatalogue(account, listings, this.store.readMarketplace());
            this.store.returns.checkSeller(id, seller);
            candidate.listings = listings;
          } catch (error) {
            const reason =
              error instanceof InputError
                ? error.message
                : 'Could not verify this seller’s catalogue. Try again later.';
            throw new FlipkartConnectionError(reason + ' Saved access has not changed.', 409);
          }
        },
      };
    return candidate;
  }

  private resetAccess(id: string) {
    this.client.resetSearch?.(id);
    this.invalidate(id);
    this.verifiedImportErrors.delete(id);
    this.store.update((state) => expirePackageSuggestions(state, id));
  }

  /** Checking the same credentials does not replace the authenticated seller.
   * A failed check still revokes access before the next queued operation. */
  private async checkSavedAccess(id: string, check: () => Promise<FlipkartConnectionStatus>) {
    let status: FlipkartConnectionStatus | undefined;
    try {
      status = await check();
      return status;
    } finally {
      if (status?.state !== 'verified') this.resetAccess(id);
    }
  }

  runLegacyCommand(
    operation: (verify?: (token: string) => Promise<void>) => Promise<FlipkartConnectionStatus>,
    action = 'save',
  ): Promise<FlipkartConnectionStatus> {
    return this.serial('flipkart-primary', async (isLatest) => {
      const candidate = action === 'connect' ? this.reconnect('flipkart-primary') : undefined;
      if (!candidate && action !== 'check') this.resetAccess('flipkart-primary');
      const result =
        action === 'check'
          ? await this.checkSavedAccess('flipkart-primary', operation)
          : await operation(candidate?.verify);
      if (candidate) this.resetAccess('flipkart-primary');
      if (action !== 'check') {
        this.store.updateMarketplace((data) => {
          const account = data.accounts.find((row) => row.id === 'flipkart-primary');
          if (account) resetCredentialChecks(account, result);
        });
      }
      if ((action === 'check' || action === 'connect') && result.state === 'verified') {
        await this.adoptLegacyAccount();
        const account = await this.importVerifiedAccount(
          'flipkart-primary',
          isLatest,
          candidate?.listings,
        );
        return { ...result, message: account.catalogImportError ?? account.connection.message };
      }
      return result;
    });
  }

  async changeConnection(input: Record<string, unknown>): Promise<MarketplaceAccount> {
    const account = this.account(input.accountId);
    return this.serial(account.id, async (isLatest) => {
      if (this.mode === 'demo')
        throw new InputError('Sample accounts do not use seller credentials.', 409);
      const connection = this.connection(account.id);
      const candidate = input.action === 'connect' ? this.reconnect(account.id) : undefined;
      if (!candidate && input.action !== 'check') this.resetAccess(account.id);
      let status: FlipkartConnectionStatus;
      switch (input.action) {
        case 'check':
          status = await this.checkSavedAccess(account.id, () => connection.check());
          break;
        case 'disconnect':
          status = await connection.disconnect();
          break;
        case 'save':
          status = await connection.save({
            applicationId: input.applicationId,
            applicationSecret: input.applicationSecret,
          });
          break;
        case 'connect':
          status = await connection.connect(
            {
              applicationId: input.applicationId,
              applicationSecret: input.applicationSecret,
            },
            candidate?.verify,
          );
          if (candidate) this.resetAccess(account.id);
          break;
        default:
          throw new InputError('Unknown account connection action.');
      }
      this.store.updateMarketplace((data, state) => {
        const current = data.accounts.find((row) => row.id === account.id)!;
        if (input.action !== 'check') resetCredentialChecks(current, status);
        recordActivity(
          state,
          'marketplace-connection',
          `${account.name}: ${String(input.action)} completed. Refresh listings before editing.`,
        );
      });
      if (input.action === 'check' || input.action === 'connect')
        return this.importVerifiedAccount(account.id, isLatest, candidate?.listings);
      return this.publicAccount(this.account(account.id));
    });
  }

  /** Caller holds this account's queue. Token verification may succeed even when
   * the catalogue import fails. Keep the saved connection and make it retryable. */
  private async importVerifiedAccount(
    id: string,
    isLatest: () => boolean,
    verifiedListings?: MarketplaceListing[],
  ): Promise<MarketplaceAccount> {
    const account = this.account(id);
    if ((await this.connection(id).status()).state !== 'verified')
      return this.publicAccount(account);
    try {
      const reading = this.refreshAccount(account, verifiedListings);
      // Other callers can join this first import until another seller command is queued.
      return (await (isLatest() ? this.shareCatalogueImport(id, reading).result : reading)).account;
    } catch (error) {
      const reason =
        error instanceof InputError || error instanceof FlipkartListingError
          ? error.message
          : 'The listing import did not complete.';
      this.verifiedImportErrors.set(id, 'API access verified. ' + reason);
      return this.publicAccount(this.account(id));
    }
  }

  private shareCatalogueImport<T extends CatalogueImport | undefined>(
    id: string,
    reading: Promise<T>,
  ): SharedCatalogueImport<T> {
    const shared: SharedCatalogueImport<T> = {
      result: reading.finally(() => {
        if (this.catalogueImports.get(id) === shared) this.catalogueImports.delete(id);
      }),
    };
    this.catalogueImports.set(id, shared);
    return shared;
  }

  async refresh(accountId: unknown): Promise<CatalogueImport> {
    const account = this.account(accountId);
    const pending = this.catalogueImports.get(account.id);
    if (pending) {
      // Inventory skips saved-only credentials. An explicit Marketplace refresh can still use them.
      return (await pending.result) ?? this.refresh(account.id);
    }
    const reading = this.serial(account.id, () => this.refreshAccount(this.account(account.id)));
    return this.shareCatalogueImport(account.id, reading).result;
  }

  private async refreshAccount(
    account: MarketplaceAccountRecord,
    verifiedListings?: MarketplaceListing[],
  ): Promise<{ account: MarketplaceAccount }> {
    const quantityChanges: string[] = [];
    if (this.mode === 'demo') {
      this.store.updateMarketplace((data, state) => {
        const observedAt = new Date().toISOString();
        const current = data.accounts.find((row) => row.id === account.id)!;
        current.lastRefreshedAt = observedAt;
        delete current.lastRefreshFailed;
        for (const listing of data.listings.filter((row) => row.accountId === account.id)) {
          listing.observedAt = observedAt;
          updateInventoryObservations(state, listing, quantityChanges);
        }
      });
    } else {
      try {
        const listings =
          verifiedListings ??
          (await this.client.listListings(
            await this.connection(account.id).getAccessToken(),
            account.id,
          ));
        // Keep the verified seller during a slow read. Invalidate outstanding
        // reviews when replacing the catalogue or when access is in doubt.
        this.invalidate(account.id);
        const reportedSeller = listings[0]?.sellerId ?? null;
        this.store.importCatalogue(account.id, reportedSeller, (data, state) => {
          const sellerId = validateSellerCatalogue(account, listings, data);
          this.store.returns.checkSeller(account.id, sellerId);
          for (const listing of listings) {
            // Preserve a previously authenticated seller binding when the current API
            // proves catalogue continuity without repeating the provider's seller ID.
            listing.sellerId = sellerId;
            const previous = data.listings.find(
              (row) => row.accountId === account.id && row.id === listing.id,
            );
            const previousSku = data.listings.find(
              (row) => row.accountId === account.id && row.sku === listing.sku,
            );
            if (
              previous &&
              (previous.productId !== listing.productId || previous.sku !== listing.sku)
            )
              throw new InputError(
                'A listing identity changed. Resolve the existing mapping before importing it.',
                409,
              );
            if (previousSku && previousSku.id !== listing.id) {
              const inventoryRows = state.listings.filter(
                (row) => row.accountId === account.id && row.sku === listing.sku,
              );
              if (
                inventoryRows.some(
                  (row) =>
                    row.itemId !== null ||
                    row.policy !== 'auto' ||
                    row.remaining !== null ||
                    row.paused,
                ) ||
                data.changes.some(
                  (row) =>
                    row.accountId === account.id &&
                    row.sku === listing.sku &&
                    ['pending', 'sending', 'checking', 'uncertain'].includes(row.state),
                )
              )
                throw new InputError(
                  'A listing identity changed. Resolve its existing mapping, stock policy or unconfirmed update before importing it.',
                  409,
                );
              // A recreated, unprotected SKU starts with new Inventory identities and pack evidence.
              const retiredIds = new Set(inventoryRows.map((row) => row.id));
              state.listings = state.listings.filter((row) => !retiredIds.has(row.id));
              state.proposals = state.proposals.filter((row) => !retiredIds.has(row.listingId));
              data.listings = data.listings.filter((row) => row !== previousSku);
              recordActivity(
                state,
                'marketplace-listing-replaced',
                `${listing.sku}: recreated marketplace listing imported without a Tally mapping or stock policy.`,
              );
            }
            listing.version = (previous?.version ?? previousSku?.version ?? 0) + 1;
            if (!previous) {
              for (const row of state.listings.filter(
                (row) =>
                  row.accountId === account.id && row.sku === listing.sku && row.itemId !== null,
              )) {
                row.verified = false;
                row.version++;
              }
            }
            if (!listing.locations.length && previous?.observedAt) {
              for (const row of state.listings) {
                if (
                  row.accountId === listing.accountId &&
                  row.sku === listing.sku &&
                  row.itemId &&
                  row.sourceScope === 'company' &&
                  previous.locations.some(
                    (loc) => loc.id === row.location && loc.status === 'ENABLED',
                  )
                )
                  row.skuMappingId = listing.id;
              }
            }
            updateInventoryObservations(state, listing, quantityChanges);
          }
          for (const row of state.listings.filter((row) => row.accountId === account.id)) {
            if (
              !listings.some(
                (listing) =>
                  listing.sku === row.sku &&
                  (listing.locations.some((location) => location.id === row.location) ||
                    (row.skuMappingId === listing.id &&
                      (!row.location || !listing.locations.length))),
              )
            ) {
              row.observed = null;
              row.observedAt = null;
              // Listing and pickup availability come from the saved catalogue. A temporary
              // omission does not contradict the seller's previously confirmed unit conversion.
              if (!row.itemId || row.sourceScope !== 'company') row.verified = false;
              row.packageAvailable = false;
              row.version++;
            }
          }
          // Retain stale identities so a reused SKU never inherits an older Tally mapping.
          const missing = data.listings
            .filter(
              (row) =>
                row.accountId === account.id &&
                !listings.some((imported) => imported.id === row.id),
            )
            .map((row) => ({
              ...row,
              observedAt: null,
              version: row.version + 1,
              locations: row.locations.map((location) => ({ ...location, quantity: null })),
            }));
          data.listings = [
            ...data.listings.filter((row) => row.accountId !== account.id),
            ...listings,
            ...missing,
          ];
          if (reportedSeller) {
            for (const row of data.listings.filter(
              (row) => row.accountId === account.id && !row.sellerId,
            ))
              row.sellerId = reportedSeller;
          }
          const current = data.accounts.find((row) => row.id === account.id)!;
          current.sellerId = sellerId;
          current.lastRefreshedAt = new Date().toISOString();
          delete current.lastRefreshFailed;
          recordActivity(
            state,
            'marketplace-refresh',
            `${account.name}: ${listings.length} listings refreshed from Flipkart.`,
          );
        });
        if (listings.length) this.verifiedAccounts.add(account.id);
      } catch (error) {
        if (!(error instanceof FlipkartListingReadUnavailable) && this.catalogVerified(account.id))
          this.invalidate(account.id);
        this.store.updateMarketplace((data, state) => {
          data.accounts.find((row) => row.id === account.id)!.lastRefreshFailed = true;
          expirePackageSuggestions(state, account.id);
        });
        throw error;
      }
    }
    this.publisher.recordQuantityChanges(quantityChanges);
    this.verifiedImportErrors.delete(account.id);
    return { account: await this.publicAccount(this.account(account.id)) };
  }

  page(parameters: URLSearchParams): MarketplacePage {
    const data = this.store.readMarketplace();
    const account = data.accounts.find((row) => row.id === parameters.get('accountId'));
    if (!account) throw new InputError('Choose an added marketplace account.', 404);
    const search = (parameters.get('search') ?? '').trim().toLocaleLowerCase();
    const status = parameters.get('status') ?? '';
    const page = requireWholeNumber(Number(parameters.get('page') ?? '1'), 'Page', 1, 1_000_000);
    const terms = search.split(/\s+/);
    const listings = data.listings.filter((row) => {
      if (row.accountId !== account.id || (status && status !== 'all' && row.status !== status))
        return false;
      if (!search) return true;
      const text = [row.sku, row.title, row.productId, row.id].join(' ').toLocaleLowerCase();
      return terms.every((term) => text.includes(term));
    });
    const state = this.store.readStockWithoutActivity();
    const visible = listings.slice((page - 1) * 20, page * 20);
    const skus = new Set(visible.map((listing) => listing.sku));
    this.describeAutomation(
      state,
      data,
      state.listings.filter((row) => row.accountId === account.id && skus.has(row.sku)),
    );
    return {
      listings: visible.map((row) => listingView(row, state)),
      catalogOwnershipVerified: this.catalogVerified(account.id),
      total: listings.length,
      page,
      pageSize: 20,
      lastRefreshedAt: account.lastRefreshedAt,
      changes: data.changes
        .filter((row) => row.accountId === account.id)
        .filter(
          (row, index) =>
            index < 200 || ['pending', 'sending', 'checking', 'uncertain'].includes(row.state),
        ),
    };
  }

  catalogVerified(accountId: string): boolean {
    return this.mode === 'demo' || this.verifiedAccounts.has(accountId);
  }

  /** Enrich the response from saved observations; displaying a status never polls a source. */
  describeAutomation(
    state: ListingStock & Pick<Snapshot, 'inventoryReservations'>,
    market = this.store.readMarketplace(),
    rows = state.listings,
    catalog?: ReturnType<typeof indexAutomationCatalog>,
  ) {
    const companies = new Map(state.companies.map((company) => [company.id, company]));
    const items = new Map(state.items.map((item) => [item.id, item]));
    const trackingIssues = new Map<string, string | null>();
    let reservations = state.inventoryReservations;
    for (const row of rows) {
      const item = items.get(row.itemId ?? '');
      const company = item && companies.get(item.companyId);
      if (!company) row.automationStatus = 'Not mapped to Tally';
      else if (row.paused) row.automationStatus = 'Paused';
      else if (!company.automation) row.automationStatus = 'Company updates off';
      else {
        try {
          catalog ??= indexAutomationCatalog(market);
          checkAutomationDestination(
            state,
            row,
            catalog,
            this.catalogVerified(row.accountId),
            item,
            'ongoing',
          );
          const needsOrderCheck = needsStockEvidence(state, row, item);
          if (state.mode === 'live') {
            if (!trackingIssues.has(company.id)) {
              trackingIssues.set(
                company.id,
                this.availability.coverageCommand('/api/billing/coverage', {
                  companyId: company.id,
                  accountId: row.accountId,
                }).issue ?? null,
              );
            }
            const issue = trackingIssues.get(company.id);
            if (needsOrderCheck && issue) throw new InputError(issue);
            if (row.policy === 'limited' && (row.remaining ?? 0) > 0 && needsOrderCheck)
              throw new InputError('Positive Limited sales need verified allowance accounting.');
          }
          const queued =
            row.syncPendingItemVersion != null ||
            !!row.orderSyncPending ||
            row.fallbackSyncQuantity !== undefined;
          const lastBlocker =
            (queued && this.blockedSyncReasons.get(row.id)) ||
            (row.orderProposalPending && row.proposalIssue) ||
            (needsOrderCheck && this.blockedSyncReasons.get('orders:' + company.id));
          let evidenceStatus: string | undefined;
          if (needsOrderCheck && item && state.mode === 'live' && !lastBlocker) {
            reservations ??= this.store.readInventoryReservations(
              rows.flatMap((listing) => (listing.itemId ? [listing.itemId] : [])),
            );
            const check = reservations[company.id];
            const issue = reservationIssue(check, item.id);
            if (issue)
              evidenceStatus = check?.usingSaved?.[item.id]
                ? 'Last calculation used saved inputs.'
                : 'Last reservation check blocked. ' + issue;
            else if (company.missedByConnector)
              evidenceStatus =
                'Connector unavailable at last check. The next check needs usable saved inputs.';
            else if (company.stockIssue === 'read-failed')
              evidenceStatus = 'Tally stock read failed. The next check needs usable saved inputs.';
          }
          row.automationStatus =
            lastBlocker ||
            (queued
              ? 'Queued for a stock check' + (evidenceStatus ? '. ' + evidenceStatus : '')
              : evidenceStatus ||
                (trackingIssues.get(company.id)
                  ? 'Ready for the next Tally change. ' + trackingIssues.get(company.id)
                  : 'Ready for the next Tally change or verified sale'));
        } catch (error) {
          if (!(error instanceof InputError)) throw error;
          row.automationStatus = 'Waiting. ' + error.message;
        }
      }
    }
  }

  private currentListingView(listing: MarketplaceListing) {
    const state = this.store.read();
    const rows = state.listings.filter(
      (row) => row.accountId === listing.accountId && row.sku === listing.sku,
    );
    this.describeAutomation(state, this.store.readMarketplace(), rows);
    return listingView(listing, state);
  }

  private async verifiedToken(accountId: string, purpose?: 'direct-edit'): Promise<string | null> {
    if (this.mode === 'demo') return null;
    const account = this.account(accountId);
    if (
      !this.verifiedAccounts.has(accountId) ||
      !account.lastRefreshedAt ||
      (purpose === 'direct-edit' && account.lastRefreshFailed)
    )
      throw new InputError(
        'Refresh listings to verify this seller account before applying or checking updates.',
        409,
      );
    return this.connection(accountId).getAccessToken();
  }

  async reviewKeepBack(input: Record<string, unknown>) {
    const checked = await this.publisher.checkKeepBack(this.account(input.accountId).id, input);
    return checked?.review ?? null;
  }

  async savedResult(input: Record<string, unknown>) {
    const accountId = this.account(input.accountId).id;
    const listingId = requireText(input.listingId, 'Listing');
    const changeId = requireText(input.changeId, 'Update');
    const key = JSON.stringify([accountId, listingId, changeId]);
    // A positive stock edit can be checking keep-back before it enters the seller queue.
    // A failed request can still have a saved attempt, which is authoritative here.
    await this.pendingDirectEdits.get(key)?.catch(() => undefined);
    await this.pending.get(accountId);
    const data = this.store.readMarketplace();
    const change = data.changes.find(
      (row) => row.accountId === accountId && row.listingId === listingId && row.id === changeId,
    );
    if (!change) return null;
    const listing = data.listings.find(
      (row) => row.accountId === accountId && row.id === listingId,
    );
    return { change, listing: listing ? this.currentListingView(listing) : null };
  }

  async apply(input: Record<string, unknown>) {
    const accountId = this.account(input.accountId).id;
    if (typeof input.requestId !== 'string') return this.applyDirect(accountId, input);
    const listingId = requireText(input.listingId, 'Listing');
    const key = JSON.stringify([accountId, listingId, input.requestId]);
    if (this.pendingDirectEdits.has(key))
      throw new InputError('This update is already in progress. Reload its saved result.', 409);
    const edit = this.applyDirect(accountId, input);
    this.pendingDirectEdits.set(key, edit);
    try {
      return await edit;
    } finally {
      this.pendingDirectEdits.delete(key);
    }
  }

  private async applyDirect(accountId: string, input: Record<string, unknown>) {
    const check = this.publisher.checkDirectEdit(accountId, input);
    const keepBack = check ? await check : null;
    return this.serial(accountId, async () => {
      const result = await this.publisher.apply(
        accountId,
        input,
        await this.verifiedToken(accountId, 'direct-edit'),
        undefined,
        { keepBack, verify: this.sellerGuard(accountId) },
      );
      if (result) result.listing = this.currentListingView(result.listing);
      return result;
    });
  }

  private sellerGuard(accountId: string): () => void {
    const revision = this.verificationRevision.get(accountId);
    return () => {
      if (
        this.stopped ||
        (this.mode === 'live' && !this.verifiedAccounts.has(accountId)) ||
        revision !== this.verificationRevision.get(accountId)
      )
        throw new InputError(
          'Seller verification changed during this check. Refresh listings and try again.',
          409,
        );
    };
  }

  async returnsCommand(path: string, input: Record<string, unknown>) {
    const { id, sellerId } = this.account(input.accountId);
    const read = () => this.store.returns.read(id, sellerId);
    if (path === '/api/returns/saved') return read();
    if (path !== '/api/returns/refresh' && path !== '/api/returns/save')
      throw new InputError('Unknown return action.', 404);
    const checkSeller = () => {
      if (this.store.cutoverManifest() || this.account(id).sellerId !== sellerId)
        throw new InputError('The workspace or seller changed. Reload saved returns.', 409);
    };
    return this.serial('returns:' + id, async () => {
      checkSeller();
      const saved = read();
      const now = new Date().toISOString();
      if (path === '/api/returns/save') {
        const updated = saveFollowUp(saved, input, saleDay(now));
        this.store.returns.write(id, sellerId, updated);
        return updated;
      }
      const range = returnWindow(input, now);
      const verify = this.sellerGuard(id);
      const token = await this.verifiedToken(id);
      verify();
      const source = this.dependencies.billingSources?.orders ?? new FlipkartBillingClient();
      const observations =
        token === null
          ? demoReturns(range, saved)
          : await this.readSellerReturns(source, token, range, sellerId ?? observedSeller(saved));
      verify();
      checkSeller();
      const updated = mergeReturns(saved, sellerId, observations, range.check);
      this.store.returns.write(id, sellerId, updated);
      return updated;
    });
  }

  private async readSellerReturns(
    source: BillingSources['orders'],
    token: string,
    range: ReturnType<typeof returnWindow>,
    sellerId: string | null,
  ) {
    if (!source.readReturnHistory) throw new InputError('Return history is unavailable.', 503);
    try {
      return await source.readReturnHistory(token, range.start, range.end, sellerId);
    } catch (error) {
      const status = error instanceof FlipkartBillingError ? error.httpStatus : undefined;
      if (status === 429)
        throw new InputError(
          'Flipkart is limiting requests. Wait before refreshing returns again.',
          429,
        );
      const failure = new InputError(
        status === 401 || status === 403
          ? 'Flipkart denied access to returns. Check the seller account and permissions in Marketplaces.'
          : 'Flipkart could not provide a complete return history. Saved returns are unchanged. Try again or choose a shorter date range.',
        502,
      );
      // The adapter replaces provider payloads with safe status and timeout details.
      if (error instanceof FlipkartBillingError) failure.cause = error;
      throw failure;
    }
  }

  async billingCommand(
    path: string,
    input: Record<string, unknown>,
    batch?: ScheduledOrderReadBatch,
  ) {
    const account = this.account(input.accountId);
    if (path === '/api/billing/tracked-page')
      return this.billLookup.command(path, input, account.id);
    if (path === '/api/billing/workspace')
      return this.billing.command(path, input, () => this.verifiedToken(account.id));
    if (path === '/api/billing/tracked-refresh') {
      const companyId = requireText(input.companyId, 'Tally company');
      const key = JSON.stringify([companyId, account.id, input.retryGroup, input.checkId]);
      const queueKey = 'billing:' + account.id;
      const existing = this.trackedRefreshes.get(key);
      const revision = this.verificationRevision.get(account.id);
      // If a billing decision or credential change intervened, read after that change.
      if (
        existing &&
        existing.queue === this.pending.get(queueKey) &&
        existing.revision === revision
      ) {
        if (!batch) existing.manual = true;
        return existing.result;
      }
      const scheduled = !!batch && input.checkId === undefined && input.retryGroup === undefined;
      if (scheduled && this.trackedCheckIsRecent(companyId, account.id)) return { saved: true };
      const result = this.serial(queueKey, async () => {
        if (!entry.manual && this.trackedCheckIsRecent(companyId, account.id)) {
          if (this.trackedRefreshes.get(key) === entry) this.trackedRefreshes.delete(key);
          return { saved: true };
        }
        return this.billLookup.command(path, input, account.id, batch);
      });
      const entry = { result, queue: this.pending.get(queueKey), revision, manual: !scheduled };
      this.trackedRefreshes.set(key, entry);
      try {
        return await result;
      } finally {
        if (this.trackedRefreshes.get(key) === entry) this.trackedRefreshes.delete(key);
      }
    }
    if (path === '/api/billing/coverage/review')
      return this.serial('stock-evidence:' + requireText(input.companyId, 'Tally company'), () =>
        this.availability.reviewChangedSetup(input),
      );
    if (path === '/api/billing/confirm-return') {
      return this.serial('stock-evidence:' + requireText(input.companyId, 'Tally company'), () =>
        this.availability.confirmSellableReturn(input, account.id, this.trackedBilling),
      );
    }
    if (
      path === '/api/billing/coverage' ||
      path === '/api/billing/coverage/start' ||
      path === '/api/billing/tracking/start'
    )
      return this.availability.coverageCommand(path, input);
    if (path === '/api/billing/pending/saved')
      return this.billing.pendingOrders(
        this.availability,
        { ...input, savedOnly: true },
        account.id,
        false,
      );
    if (path === '/api/billing/pending' || path === '/api/billing/pending/recheck') {
      return this.serial('stock-evidence:' + requireText(input.companyId, 'Tally company'), () =>
        this.billing.pendingOrders(this.availability, input, account.id, path.endsWith('/recheck')),
      );
    }
    if (
      [
        '/api/billing/tracked-bills',
        '/api/billing/lookup-order',
        '/api/billing/open-returns',
        '/api/billing/review-order-conflict',
        '/api/billing/pickup-count',
        '/api/billing/find-bill',
        '/api/billing/link-bill',
        '/api/billing/release-bill',
      ].includes(path)
    ) {
      return this.serial('billing:' + account.id, () =>
        this.billLookup.command(path, input, account.id),
      );
    }
    // A long period of order history must not delay an urgent stock correction.
    // Revalidate seller ownership if credentials or catalogue access change meanwhile.
    return this.serial('billing:' + account.id, () =>
      this.billing.command(
        path,
        input,
        () => this.verifiedToken(account.id),
        this.sellerGuard(account.id),
        this.trackedBilling,
      ),
    );
  }

  private trackedCheckIsRecent(companyId: string, accountId: string) {
    const from = this.store.readBillingTrackingStart(companyId);
    if (!from) return false;
    const state = this.store.read();
    const ctx = stockConfiguration(
      state,
      this.store.readMarketplaceCatalogue(),
      this.store.readBilling(),
      companyId,
    );
    const check = this.store.readTrackedBillCheck(
      companyId,
      accountId,
      trackedBillCheckSignature(ctx, from),
    );
    const age = check?.complete ? Date.now() - Date.parse(check.to) : Infinity;
    return age >= 0 && age < state.settings.marketplaceSeconds * 1000;
  }

  prepareResume(initial: ListingStock, companyId: string, selected: Listing[]) {
    const sellerDecisionCurrent = this.captureSellerDecisions(selected);
    // Check for reusable results inside the company queue. A scheduled scan or
    // another Resume ahead of us may have just saved the reservations we need.
    return this.serial('stock-evidence:' + companyId, async () => {
      const options = { explicit: 'resume' as const, sellerDecisionCurrent };
      if (!this.store.readInventoryReservationScope(companyId))
        return saveCalculation(this.store, initial, companyId, selected, options);
      const current = this.store.readStockWithoutActivity();
      const saved = recentResumeReservations(this.store, current, companyId, selected, (id) =>
        this.catalogVerified(id),
      );
      const batch = {};
      const sources = saved
        ? undefined
        : await checkCalculationStock(
            initial,
            selected,
            (itemId) => this.availability.forItem(companyId, itemId, batch, 'resume'),
            true,
          );
      return saveCalculation(this.store, initial, companyId, selected, {
        ...options,
        savedReservations: saved,
        sources,
      });
    });
  }

  availableStock(
    companyId: string,
    itemId: string,
    batch?: object,
    purpose: StockEvidencePurpose = 'publish',
  ) {
    return this.serial('stock-evidence:' + companyId, () =>
      this.availability.forItem(companyId, itemId, batch, purpose),
    );
  }

  async observeAutomationListing(listing: MarketplaceListing) {
    const verify = this.sellerGuard(listing.accountId);
    const token = await this.verifiedToken(listing.accountId);
    const current =
      token === null
        ? listing
        : await this.client.getListing(token, listing, { requireCurrentStatus: true });
    verify();
    if (!sameListingIdentity(listing, current))
      throw new InputError(
        'The marketplace returned a different listing. Refresh the seller account before enabling updates.',
        409,
      );
    return { current, verify };
  }

  checkStockOrders(
    companyId: string,
    batch: object,
    blockedItems?: Map<string, string>,
  ): Promise<string | void> {
    return this.serial('stock-evidence:' + companyId, () =>
      this.availability.checkOrders(companyId, batch, blockedItems),
    );
  }

  inventoryReservations(companyId: string, saveForInventory = true) {
    const key = JSON.stringify([companyId, saveForInventory]);
    const pending = this.inventoryReads.get(key);
    if (pending) return pending;
    const read = this.serial('stock-evidence:' + companyId, () =>
      this.availability.inventoryReservations(companyId, saveForInventory),
    ).finally(() => this.inventoryReads.delete(key));
    this.inventoryReads.set(key, read);
    return read;
  }

  onStockOrdersPending(listener: (companyId: string, batch?: object) => void): () => void {
    this.orderListeners.add(listener);
    return () => {
      this.orderListeners.delete(listener);
    };
  }

  supersedeInventoryReview(listingId: string) {
    this.sellerDecisions.set(listingId, (this.sellerDecisions.get(listingId) ?? 0) + 1);
  }

  captureSellerDecisions(listings: Listing[]) {
    const captured = new Map(listings.map(({ id }) => [id, this.sellerDecisions.get(id)]));
    return (id: string) => captured.get(id) === this.sellerDecisions.get(id);
  }

  captureCalculatedReview(
    state: Snapshot,
    listing: Listing,
    destination: MarketplaceListing,
  ): CalculatedReview {
    const sourceKey = (snapshot: ListingStock, row: Listing) => {
      const item = snapshot.items.find((entry) => entry.id === row.itemId);
      return JSON.stringify([
        snapshot.settings.tallyUrl,
        item?.id,
        item?.companyId,
        item?.externalId,
        item?.unit,
        item?.name,
        item?.keepBackUnits,
        row.accountId,
        row.sku,
        row.location,
        row.skuMappingId,
        row.packSize,
        row.packSource,
        row.verified,
        row.sourceScope,
        row.tyreFloor,
        !!row.tyreAdvertise100,
        row.paused,
        row.policy,
        row.remaining,
        this.publisher.setupVersion(row),
        this.sellerDecisions.get(row.id),
      ]);
    };
    const capturedKey = sourceKey(state, listing);
    return {
      observed: listing.observed,
      syncPendingItemVersion: listing.syncPendingItemVersion,
      orderSyncPending: listing.orderSyncPending,
      verify: (current, row, marketplace) => {
        if (
          sourceKey(current, row) !== capturedKey ||
          !sameListingIdentity(destination, marketplace)
        )
          throw new InputError(
            'The mapping, source or stock policy changed. Open a fresh review.',
            409,
          );
      },
    };
  }

  publishInventory(
    intent: InventoryIntent,
    batch?: object,
    verifyReview?: () => void,
  ): Promise<InventoryPublication> {
    return this.publishCheckedInventory(intent, batch, verifyReview);
  }

  private async publishCheckedInventory(
    intent: InventoryIntent,
    batch: object | undefined,
    verifyReview: (() => void) | undefined,
    recheck?: 'pickup' | 'claims' | 'review',
  ): Promise<InventoryPublication> {
    const state = readPublicationStock(this.store, intent);
    const row = state.listings.find((entry) => entry.id === intent.listingId);
    const identity = { listingId: intent.listingId, sku: row?.sku ?? '' };
    let failedStockGuard: InputError | undefined;
    try {
      if (!row) throw new InputError('The listing is no longer mapped.', 409);
      // A different pass can finish this job while earlier listings are being checked.
      // Reject obsolete work before scanning orders. Dispatch still verifies the full target.
      if (
        !intent.draft &&
        !intent.trial &&
        (row.paused ||
          row.version !== intent.listingVersion ||
          (row.syncPendingItemVersion == null &&
            !row.orderSyncPending &&
            row.fallbackSyncQuantity === undefined) ||
          !state.items.some(
            (item) => item.id === row.itemId && item.version === intent.itemVersion,
          ))
      )
        throw new InputError('This automatic update is no longer current.', 409);
      const destinations = this.store
        .readMarketplaceCatalogue()
        .listings.filter((entry) => entry.accountId === row.accountId && entry.sku === row.sku);
      if (destinations.length > 1)
        throw new InputError(
          'Refresh the seller account to verify a unique listing for this SKU.',
          409,
        );
      const [marketplace] = destinations;
      if (!marketplace)
        throw new InputError('Refresh the seller account to locate this listing.', 409);
      if (intent.calculatedReview) {
        intent.calculatedReview.verify(state, row, marketplace);
        // Freeze the versions used for this new check. The transaction rechecks them
        // after order, seller and destination reads, including on the no-write paths.
        intent = {
          ...intent,
          itemVersion: state.items.find((item) => item.id === row.itemId)!.version,
          listingVersion: row.version,
        };
      }
      // Keep slow order and bill reads off the seller's write queue so an
      // explicit zero or pause can still take effect during reconciliation.
      const protectedStock =
        !intent.draft?.edited &&
        (this.mode === 'live' || this.store.readStockCoverage(intent.companyId)) &&
        (needsStockEvidence(state, row) || intent.fallbackRetry !== undefined);
      // Trials use read-only Flipkart evidence, but still dispatch real stock.
      if (protectedStock && intent.trial && this.store.websitePools().has(row.itemId!))
        await this.dependencies.refreshWebsite?.(intent.companyId);
      let evidence = protectedStock
        ? await this.availableStock(
            intent.companyId,
            row.itemId!,
            batch,
            intent.trial ? 'preview' : 'publish',
          )
        : undefined;
      const keepBack =
        intent.draft?.edited && intent.draft.quantity > 0 && row.location
          ? await checkManualKeepBack(
              state,
              marketplace,
              row.location,
              (company, item) => this.availableStock(company, item, batch, 'preview'),
              this.store,
            )
          : null;
      const verifySeller = this.sellerGuard(row.accountId);
      let destination: MarketplaceListing | undefined;
      for (;;) {
        let retry: string | number | undefined;
        const result = await this.serial(row.accountId, async () => {
          verifySeller();
          const token = await this.verifiedToken(row.accountId);
          const current = readPublicationStock(this.store, intent);
          if (evidence && (intent.orderOnly || intent.fallbackRetry !== undefined)) {
            // A retry can discover the next sale itself, before dispatch. Follow
            // that receipt only for a reduction with the same item and listing versions.
            const orderOnly = current.listings.find(
              (listing) => listing.id === intent.listingId,
            )?.orderSyncPending;
            if (orderOnly && (recheck === 'claims' || evidence.scan.queuedReceipts.has(orderOnly)))
              intent = { ...intent, orderOnly, fallbackRetry: undefined, reduceOnly: true };
          }
          if (intent.fallbackRetry !== undefined) {
            const desired = desiredStock(current, row, 'current', evidence?.available);
            if (desired === intent.fallbackRetry) {
              if (
                this.store
                  .readMarketplaceForListing(row.accountId, marketplace.id)
                  .changes.some((change) => blocksListing(change, row.accountId, marketplace.id))
              )
                throw new InputError(
                  'Check the previous update result before reconciling this listing.',
                  409,
                );
              verifyReview?.();
              verifySeller();
              evidence?.verify();
              const verifyTarget = (latest: ListingStock) => {
                const { listing } = inventoryTarget(
                  latest,
                  intent,
                  marketplace,
                  evidence?.available,
                  'prepare',
                );
                if (!evidence?.fallback) delete listing.fallbackSyncQuantity;
              };
              if (evidence?.fallback) {
                verifyTarget(current);
                retry = desired;
              } else this.store.update(verifyTarget);
              return { unchangedInputs: true as const };
            }
            intent = { ...intent, reduceOnly: desired < intent.fallbackRetry };
          }
          const { listing, quantity } = inventoryTarget(
            current,
            intent,
            marketplace,
            evidence?.available,
            'prepare',
          );
          const fallbackTarget = evidence?.fallback
            ? desiredStock(current, listing, 'current', evidence.available)
            : undefined;
          if (!intent.draft && !intent.trial && fallbackTarget !== undefined)
            retry = intent.orderOnly ?? fallbackTarget;
          return this.publisher.apply(
            row.accountId,
            {
              listingId: marketplace.id,
              version: marketplace.version,
              edit: { kind: 'stock', locationId: listing.location, quantity, automation: 'once' },
            },
            token,
            intent,
            {
              available: evidence?.available,
              orderScan: intent.orderOnly && batch ? evidence?.scan : undefined,
              fallbackTarget,
              stockRecheck: { destination },
              keepBack,
              verify: () => {
                verifyReview?.();
                verifySeller();
                try {
                  evidence?.verify();
                } catch (error) {
                  if (error instanceof StockCheckChanged || error instanceof BillingClaimsChanged)
                    failedStockGuard = error;
                  throw error;
                }
              },
            },
          );
        });
        if (result && 'recheckStock' in result) {
          // The detailed listing twice identified this enabled pickup but omitted its
          // inventory. Release the seller queue for the independent order and Tally reads.
          destination = result.recheckStock;
          verifySeller();
          verifyReview?.();
          evidence = await this.availableStock(intent.companyId, row.itemId!);
          continue;
        }
        const verified = retry === undefined ? identity : { ...identity, confirmedRetry: retry };
        if (result && 'unchangedInputs' in result)
          return {
            ...verified,
            status: 'unchanged',
            unchangedCalculation: true,
            message: 'The stock calculation is unchanged. No update was sent.',
          };
        if (!result)
          return {
            ...verified,
            status: 'unchanged',
            message: intent.draft?.edited
              ? `Stock is already ${intent.draft.quantity === 0 ? 'zero' : intent.draft.quantity}. Tally sync paused for this location.`
              : intent.calculatedReview && intent.draft?.resumeOnPublish
                ? 'The current marketplace quantity already matches. Tally sync resumed for this location.'
                : 'The current marketplace quantity already matches.',
          };
        if ('latestQuantity' in result)
          return result.alreadyCurrent
            ? {
                ...identity,
                status: 'unchanged',
                message: `Listing stock already matches the latest calculated quantity of ${result.latestQuantity}. No update was sent.`,
              }
            : {
                ...identity,
                status: 'blocked',
                latestQuantity: result.latestQuantity,
                message: 'Calculated stock changed. Review the latest quantity before publishing.',
              };
        const status =
          result.change.state === 'confirmed' || result.change.state === 'failed'
            ? result.change.state
            : 'uncertain';
        return {
          ...(status === 'confirmed' ? verified : identity),
          status,
          ...(!intent.draft &&
            !intent.trial &&
            status === 'uncertain' &&
            result.change.stockRequestFinality === 'completed' && {
              pendingChangeId: result.change.id,
            }),
          ...(result.waitingForStockReadback && { waitingFor: 'confirmation' as const }),
          message: intent.draft?.edited
            ? result.change.message + ' Tally sync paused for this location.'
            : result.change.message,
        };
      }
    } catch (error) {
      // The final stock guard runs before any submission. Leave the seller
      // queue, pick up the newer scan and compare against the original review.
      if (
        failedStockGuard &&
        error === failedStockGuard &&
        !recheck &&
        intent.calculatedReview &&
        batch
      )
        return this.publishCheckedInventory(intent, batch, verifyReview, 'review');
      if (
        error instanceof StockMappingObservationChanged ||
        error instanceof BillingClaimsChanged
      ) {
        if (batch) this.availability.discardPublicationCheck(intent.companyId, batch);
        // Both guards run before dispatch. Recalculate an automatic target once
        // outside the seller queue. A seller's reviewed quantity still needs review.
        if (!recheck && error instanceof BillingClaimsChanged && !intent.draft && !intent.trial)
          return this.publishCheckedInventory(intent, batch, verifyReview, 'claims');
        if (!recheck && error instanceof StockMappingObservationChanged && error.affectsOtherPickup)
          return this.publishCheckedInventory(intent, batch, verifyReview, 'pickup');
      }
      if (
        error instanceof FlipkartListingReadUnavailable ||
        error instanceof WaitingForListingStock
      )
        return {
          ...identity,
          status: 'blocked',
          waitingFor: 'listing',
          message:
            error instanceof WaitingForListingStock
              ? error.message
              : intent.draft || intent.trial
                ? 'Flipkart’s listing details are temporarily unavailable. Retry when the listing can be checked.'
                : 'Waiting for Flipkart listing details. The next automatic stock check will retry.',
        };
      return {
        ...identity,
        status: 'blocked',
        ...(error instanceof BlockedReservations &&
          !intent.trial &&
          !intent.draft && { blockedReservation: true }),
        message:
          error instanceof InputError || error instanceof FlipkartListingError
            ? error.message
            : 'Could not verify the seller account or listing. Refresh and retry.',
      };
    }
  }

  private refreshInventoryCatalogue(account: MarketplaceAccountRecord) {
    const id = account.id;
    const shared =
      this.catalogueImports.get(id) ??
      this.shareCatalogueImport(
        id,
        this.serial(id, async () => {
          // A credential change may already be queued. Recheck eligibility once it finishes.
          const current = this.account(id);
          if (current.lastRefreshedAt || this.verifiedImportErrors.has(id))
            return this.refreshAccount(current);
        }),
      );
    return (shared.inventoryStatus ??= shared.result.then(
      (imported) => (imported ? 'refreshed' : 'skipped'),
      (error) => {
        const retry = error instanceof FlipkartListingReadUnavailable && this.catalogVerified(id);
        this.store.update((state) =>
          recordActivity(
            state,
            'catalog-refresh',
            retry
              ? `${account.name}: listing refresh temporarily unavailable. Keeping confirmed pack sizes and retrying automatically.`
              : `${account.name}: could not refresh marketplace listings. Check the seller account connection.`,
            { level: 'warning' },
          ),
        );
        return 'failed';
      },
    ));
  }

  async refreshInventoryCatalogues(
    accountIds?: ReadonlySet<string>,
  ): Promise<InventoryCatalogueResult[]> {
    const data = this.store.readMarketplaceCatalogue();
    const accounts = new Map(data.accounts.map((account) => [account.id, account]));
    const results: InventoryCatalogueResult[] = [];
    for (const accountId of accountIds ?? accounts.keys()) {
      const account = accounts.get(accountId);
      const status =
        account && !this.stopped ? await this.refreshInventoryCatalogue(account) : 'skipped';
      results.push({ accountId, name: account?.name ?? 'Seller account', status });
    }
    return results;
  }

  /** Revisit imported accounts and retry a verified connection's failed first import. */
  async refreshInventoryAccounts(): Promise<boolean> {
    return (await this.refreshInventoryCatalogues()).every((result) => result.status !== 'failed');
  }

  /** Read exact stock destinations without occupying the seller's command queue or sending stock. */
  async recheckStockSubmissions(now: number): Promise<void> {
    if (this.mode !== 'live' || this.stopped) return;
    const unresolved = this.store
      .readMarketplace()
      .changes.filter(
        (change) =>
          change.state === 'uncertain' &&
          change.edit.kind === 'stock' &&
          change.stockRequestFinality !== 'not-sent',
      );
    const remaining = new Set(unresolved.map((change) => change.id));
    for (const id of this.stockRechecks.keys()) {
      if (!remaining.has(id)) this.stockRechecks.delete(id);
    }
    const due = unresolved
      .filter((change) => this.catalogVerified(change.accountId))
      .map((change) => ({
        change,
        due: this.stockRechecks.get(change.id)?.due ?? Date.parse(change.updatedAt),
      }))
      .filter((entry) => entry.due <= now)
      .sort((a, b) => a.due - b.due)
      .slice(0, 4);
    await Promise.all(
      due.map(async ({ change }) => {
        const delay = Math.min((this.stockRechecks.get(change.id)?.delay ?? 15_000) * 2, 600_000);
        this.stockRechecks.set(change.id, { due: now + delay, delay });
        const verify = this.sellerGuard(change.accountId);
        let token: string | null;
        try {
          token = await this.verifiedToken(change.accountId);
          verify();
        } catch {
          // Access can expire after catalogue verification. Keep this attempt blocked.
          return;
        }
        try {
          await this.publisher.reconcile(change.accountId, change.id, token, verify);
        } catch (error) {
          if (!(error instanceof InputError)) throw error;
          // The account, listing or request changed during this read.
        }
      }),
    );
  }

  reconcile(input: Record<string, unknown>) {
    const account = this.account(input.accountId);
    return this.serial(account.id, async () => {
      const result = await this.publisher.reconcile(
        account.id,
        requireText(input.changeId, 'Update'),
        await this.verifiedToken(account.id),
        this.sellerGuard(account.id),
      );
      return { ...result, listing: this.currentListingView(result.listing) };
    });
  }

  recoverStock(input: Record<string, unknown>, action: 'review' | 'approve') {
    const account = this.account(input.accountId);
    const changeId = requireText(input.changeId, 'Update');
    return this.serial(account.id, async () => {
      const verify = this.sellerGuard(account.id);
      const token = await this.verifiedToken(account.id, 'direct-edit');
      verify();
      if (action === 'review') return this.recovery.review(account.id, changeId, token, verify);
      const result = await this.recovery.approve(
        account.id,
        changeId,
        requireText(input.reviewId, 'Recovery review'),
        token,
        verify,
      );
      return { ...result, listing: this.currentListingView(result.listing) };
    });
  }

  changePolicy(input: Record<string, unknown>): Promise<MarketplaceListingView> {
    const account = this.account(input.accountId);
    return this.serial(account.id, async () => {
      if (input.confirmed !== true || input.policy !== 'auto')
        throw new InputError('Explicitly confirm returning this listing to automatic policy.');
      const updated = this.store.updateMarketplace((data, state) => {
        const listing = findMarketplaceListing(
          data,
          account.id,
          requireText(input.listingId, 'Listing'),
        );
        if (listing.version !== input.version)
          throw new InputError('Refresh the listing before changing its policy.', 409);
        const rows = state.listings.filter(
          (row) =>
            row.accountId === account.id &&
            row.sku === listing.sku &&
            row.location === input.locationId,
        );
        if (!rows.length) throw new InputError('Choose a valid inventory destination.');
        for (const row of rows) {
          // A pending correction belongs to the old restriction. Returning to
          // Auto must wait for its own Tally change or an explicit publication.
          if (row.policy !== 'auto') {
            delete row.fallbackSyncQuantity;
            row.syncPendingItemVersion = null;
            row.orderSyncPending = null;
          }
          row.policy = 'auto';
          row.remaining = null;
          row.version++;
        }
        state.proposals = state.proposals.filter(
          (proposal) => !rows.some((row) => row.id === proposal.listingId),
        );
        listing.version++;
        recordActivity(
          state,
          'marketplace-policy',
          `${listing.sku}: seller explicitly returned the location to automatic policy. Pause retained; marketplace stock unchanged.`,
        );
        return listing;
      });
      return this.currentListingView(updated);
    });
  }

  stop(): void {
    this.stopped = true;
  }
  async idle(): Promise<void> {
    await Promise.allSettled([...this.pending.values(), ...this.pendingDirectEdits.values()]);
    if (this.stopped) for (const connection of this.connections.values()) connection.stop();
    await Promise.all([...this.connections.values()].map((connection) => connection.idle()));
  }
}
