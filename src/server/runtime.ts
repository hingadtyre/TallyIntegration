import { HostedListingsClient } from '../hosted/marketplace.js';
import { hostedFromEnvironment } from '../hosted/workspace.js';
import { FlipkartBillingClient } from '../adapters/flipkart-billing.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createOwnershipServer, type Server as OwnershipServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Diagnostics } from './diagnostics.js';
import { FlipkartConnection } from './flipkart-connection.js';
import { createApp, type RuntimeHealth } from './http.js';
import { InventoryService } from './service.js';
import { OdooService } from './odoo-service.js';
import { ShopKey } from './odoo-key.js';
import { WindowsCredentialProtector } from './flipkart-credentials.js';
import { Store } from './store.js';
import { MarketplaceService } from './marketplace-service.js';
import { liveDashboardPort } from '../shared/dashboard-port.js';
import { isFullyQualifiedPath } from './filesystem-path.js';
import { WorkspaceInUseError } from './workspace-in-use.js';

type WorkspaceMode = 'live' | 'demo';

export interface RuntimePaths {
  appRoot: string;
  webRoot: string;
  dataDirectory: string;
}

export interface RuntimeRecord extends RuntimeHealth {
  pid: number;
  url: string;
  token: string;
}

function requireLocalAbsolutePath(path: string): void {
  if (!isFullyQualifiedPath(path)) {
    throw new Error(
      'STOCKBRIDGE_DATA_DIR must be an absolute local folder, not a network or device path.',
    );
  }
}

export function resolveRuntimePaths(
  dataDirectory?: string,
  moduleUrl = import.meta.url,
): RuntimePaths {
  const appRoot = resolve(dirname(fileURLToPath(moduleUrl)), '../../..');
  const selectedDirectory = dataDirectory ?? join(appRoot, '.data');
  requireLocalAbsolutePath(selectedDirectory);
  return {
    appRoot,
    webRoot: join(appRoot, 'dist', 'web'),
    dataDirectory: resolve(selectedDirectory),
  };
}

/** The operating system releases this ownership when a process exits, including a crash. */
export async function acquireWorkspaceOwnership(
  dataDirectory: string,
  mode: WorkspaceMode,
): Promise<{
  dataDirectory: string;
  release(): Promise<void>;
}> {
  requireLocalAbsolutePath(dataDirectory);
  mkdirSync(dataDirectory, { recursive: true });
  const canonicalDirectory = realpathSync.native(dataDirectory);
  requireLocalAbsolutePath(canonicalDirectory);
  // Linux containers have separate socket namespaces but share the workspace volume.
  if (process.platform === 'linux') {
    const lock = new DatabaseSync(join(canonicalDirectory, mode + '.owner.sqlite'));
    try {
      lock.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      lock.close();
      if ((error as { errcode?: number }).errcode === 5)
        throw new WorkspaceInUseError(
          'This workspace already has a running publisher or restore.',
          { cause: error },
        );
      throw error;
    }
    let released = false;
    return {
      dataDirectory: canonicalDirectory,
      async release() {
        if (!released) {
          released = true;
          lock.close();
        }
      },
    };
  }
  const identity =
    process.platform === 'win32' ? canonicalDirectory.toLowerCase() : canonicalDirectory;
  const key = createHash('sha256').update(`${identity}\0${mode}`).digest('hex');
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\stockbridge-${key}` : null;
  if (address === null)
    throw new Error('Stockbridge workspace ownership currently supports Windows and Linux.');
  const owner = createOwnershipServer((connection) => connection.destroy());
  try {
    await new Promise<void>((accept, reject) => {
      owner.once('error', reject);
      owner.listen(address, () => {
        owner.off('error', reject);
        accept();
      });
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new WorkspaceInUseError(
        `Stockbridge ${mode} is already running for this data folder. Open its dashboard or stop that instance before starting another.`,
        { cause: error },
      );
    }
    throw new Error(
      'Could not reserve this Stockbridge workspace. Check the data folder and Windows permissions.',
      { cause: error },
    );
  }
  let released: Promise<void> | undefined;
  return {
    dataDirectory: canonicalDirectory,
    release() {
      return (released ??= closeOwnership(owner));
    },
  };
}

function closeOwnership(owner: OwnershipServer): Promise<void> {
  return new Promise((accept, reject) =>
    owner.close((error) => (error ? reject(error) : accept())),
  );
}

function removeOwnRuntimeRecord(file: string, instanceId: string): void {
  try {
    const saved: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (
      saved &&
      typeof saved === 'object' &&
      'instanceId' in saved &&
      saved.instanceId === instanceId
    )
      rmSync(file);
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error;
  }
}

export async function startRuntime(
  options: {
    mode?: WorkspaceMode;
    dataDirectory?: string;
    port?: number;
    loopbackOnly?: boolean;
  } = {},
): Promise<{ record: RuntimeRecord; port: number; stop(): Promise<void> }> {
  const mode = options.mode ?? 'live';
  const port = options.port ?? (mode === 'demo' ? 4311 : liveDashboardPort());
  const paths = resolveRuntimePaths(options.dataDirectory ?? process.env.STOCKBRIDGE_DATA_DIR);
  const packageInfo = JSON.parse(readFileSync(join(paths.appRoot, 'package.json'), 'utf8')) as {
    version?: unknown;
  };
  if (typeof packageInfo.version !== 'string')
    throw new Error(
      'Stockbridge application version is missing. Reinstall the application package.',
    );
  const owner = await acquireWorkspaceOwnership(paths.dataDirectory, mode);
  const runtimeFile = join(owner.dataDirectory, `${mode}.runtime.json`);
  const instanceId = randomUUID();
  const token = randomBytes(32).toString('hex');
  const health: RuntimeHealth = {
    application: 'stockbridge',
    version: packageInfo.version,
    mode,
    instanceId,
    publishingEnabled: true,
  };
  let hosted: ReturnType<typeof hostedFromEnvironment>;
  let store: Store | undefined;
  let service: InventoryService | undefined;
  let odoo: OdooService | undefined;
  let flipkart: FlipkartConnection | undefined;
  let marketplaces: MarketplaceService | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  let stopping: Promise<void> | undefined;
  const diagnostics = new Diagnostics(join(owner.dataDirectory, `${mode}.diagnostics.ndjson`));

  async function waitForPendingWork(): Promise<void> {
    const results = await Promise.allSettled([
      service?.idle(),
      odoo?.idle(),
      marketplaces?.idle(),
      flipkart?.idle(),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  async function cleanup(): Promise<void> {
    try {
      try {
        hosted?.bridge.close();
        odoo?.stop();
        service?.stop();
        marketplaces?.stop();
        if (!marketplaces) flipkart?.stop();
      } finally {
        if (app?.listening) {
          await new Promise<void>((accept, reject) =>
            app!.close((error) => (error ? reject(error) : accept())),
          );
        }
      }
    } finally {
      try {
        try {
          await waitForPendingWork();
        } finally {
          store?.close();
          hosted?.close();
        }
      } finally {
        try {
          removeOwnRuntimeRecord(runtimeFile, instanceId);
        } finally {
          await owner.release();
        }
      }
    }
  }

  function stop(): Promise<void> {
    return (stopping ??= cleanup());
  }

  try {
    store = new Store(join(owner.dataDirectory, `${mode}.sqlite`), mode);
    hosted = hostedFromEnvironment(owner.dataDirectory, paths.appRoot);
    health.publishingEnabled = !hosted?.readOnly;
    const workspaceStore = store;
    flipkart = new FlipkartConnection(owner.dataDirectory, mode, {
      credentialStore: hosted?.credentials(owner.dataDirectory),
      onChecked: (at, failed) =>
        workspaceStore.recordConnectionCheck('flipkart-primary', at, failed),
    });
    marketplaces = new MarketplaceService(store, owner.dataDirectory, {
      legacyConnection: flipkart,
      refreshWebsite: async (companyId) => {
        await odoo?.refreshForStock(companyId);
      },
      credentials: hosted?.credentials,
      client: hosted
        ? new HostedListingsClient(() => !hosted!.readOnly && !workspaceStore.cutoverManifest())
        : undefined,
      billingSources: hosted
        ? { tally: hosted.bridge.reader, orders: new FlipkartBillingClient() }
        : undefined,
    });
    await marketplaces.initialize();
    if (mode === 'demo') store.installDemoWorkspace();
    service = new InventoryService(store, {
      diagnostics,
      marketplaces,
      hosted: hosted
        ? () => {
            const { active, needsUpdate, online } = hosted!.bridge.status();
            const connectorStatus = needsUpdate ? 'update-required' : online ? 'online' : 'offline';
            return {
              connectorStatus: active ? connectorStatus : undefined,
              readOnly: hosted!.readOnly,
            };
          }
        : undefined,
      createTallyReader: hosted?.bridge.reader,
    });
    odoo = new OdooService(
      store,
      () => service!.snapshot(),
      new ShopKey(store, hosted?.protector ?? new WindowsCredentialProtector()),
      () => !!hosted?.readOnly || !!workspaceStore.cutoverManifest(),
      undefined,
      (companyId) => service!.ordersPending(companyId),
      hosted?.bridge.reader,
      (companyId) => service!.refreshStockForBillMatch(companyId),
    );
    app = createApp(
      service,
      paths.webRoot,
      {
        health,
        stopToken: token,
        requestStop() {
          void stop().catch((error) => {
            diagnostics.error('shutdown', error);
            console.error(
              'Stockbridge could not finish shutting down. Check its diagnostic log before restarting.',
            );
            process.exitCode = 1;
          });
        },
      },
      flipkart,
      marketplaces,
      hosted,
      odoo,
    );
    const server = app;
    await new Promise<void>((accept, reject) => {
      server.once('error', reject);
      server.listen(port, hosted && !options.loopbackOnly ? '0.0.0.0' : '127.0.0.1', () => {
        server.off('error', reject);
        accept();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Stockbridge did not open its local dashboard.');
    const record: RuntimeRecord = {
      ...health,
      pid: process.pid,
      url: hosted?.origin.origin ?? `http://127.0.0.1:${address.port}`,
      token,
    };
    const temporaryFile = join(owner.dataDirectory, `${mode}.runtime.${instanceId}.tmp`);
    try {
      writeFileSync(temporaryFile, JSON.stringify(record, null, 2), { flag: 'wx', mode: 0o600 });
      renameSync(temporaryFile, runtimeFile);
    } finally {
      rmSync(temporaryFile, { force: true });
    }
    service.start();
    odoo.start();
    service.log(
      'startup',
      `${mode} dashboard started; Inventory sync follows the saved company and listing settings.`,
    );
    server.on('error', (error) => {
      diagnostics.error('http-server', error);
      void stop().catch((shutdownError) => diagnostics.error('shutdown', shutdownError));
      process.exitCode = 1;
    });
    return { record, port: address.port, stop };
  } catch (error) {
    await stop();
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new Error(
        `Dashboard port ${port} is already in use. Stop the existing application or choose the correct workspace.`,
        { cause: error },
      );
    }
    throw error;
  }
}
