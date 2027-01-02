import type { HostedWorkspace } from '../hosted/workspace.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { FlipkartConnectionError, type FlipkartConnection } from './flipkart-connection.js';
import type { InventoryService } from './service.js';
import { InputError } from './validation.js';
import { FlipkartListingError } from '../adapters/flipkart-listings.js';
import { runMarketplaceCommand } from './marketplace-http.js';
import { documentDownload, receiveChunk, isDocumentChunk } from './document-http.js';
import type { MarketplaceService } from './marketplace-service.js';
import type { FlipkartConnectionStatus } from '../shared/contracts.js';

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

export interface RuntimeHealth {
  application: 'stockbridge';
  version: string;
  mode: 'live' | 'demo';
  instanceId: string;
  publishingEnabled: boolean;
}

interface RuntimeControl {
  health: RuntimeHealth;
  stopToken: string;
  requestStop(): void;
}

type MarketplaceConnection = Pick<
  FlipkartConnection,
  'status' | 'connect' | 'save' | 'check' | 'disconnect'
>;

async function runFlipkartCommand(
  connection: MarketplaceConnection | undefined,
  path: string,
  input: Record<string, unknown>,
  verifySeller?: (token: string) => Promise<void>,
): Promise<FlipkartConnectionStatus> {
  if (!connection) throw new InputError('Flipkart connection is unavailable in this runtime.', 503);
  switch (path) {
    case '/api/flipkart/connect':
    case '/api/flipkart/save': {
      if (typeof input.applicationId !== 'string' || typeof input.applicationSecret !== 'string')
        throw new InputError('Enter the application ID and application secret.');
      const credentials = {
        applicationId: input.applicationId,
        applicationSecret: input.applicationSecret,
      };
      return path === '/api/flipkart/save'
        ? connection.save(credentials)
        : connection.connect(credentials, verifySeller);
    }
    case '/api/flipkart/check':
      return connection.check();
    case '/api/flipkart/disconnect':
      return connection.disconnect();
    default:
      throw new InputError('Route not found.', 404);
  }
}

function requireRuntimeAuthorization(request: IncomingMessage, token: string): void {
  const actual = Buffer.from(request.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new InputError('This action requires the current app instance authorization.', 403);
  }
}

export async function readJsonObject(
  request: IncomingMessage,
  limit = 100_000,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new InputError('Request too large.', 413);
    chunks.push(chunk);
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data as Record<string, unknown>;
  } catch {
    throw new InputError('Send a JSON object.');
  }
}

export function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

function requireDashboardRequest(request: IncomingMessage, path: string): void {
  if (
    request.headers['x-stockbridge-request'] !== '1' ||
    (!request.headers['content-type']?.startsWith('application/json') &&
      !isDocumentChunk(request, path))
  ) {
    throw new InputError('Use the local dashboard for this action.', 403);
  }
  if (
    request.headers.origin &&
    !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(request.headers.origin)
  ) {
    throw new InputError('Untrusted page origin.', 403);
  }
}

async function runCommand(
  service: InventoryService,
  path: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  switch (path) {
    case '/api/refresh':
      return input.discoveryOnly === true
        ? service.discoverCompanies()
        : service.refresh(input.companyId);
    case '/api/inventory/refresh':
      return service.refreshInventory(input.companyId, input.accountId, {
        background: input.background === true,
      });
    case '/api/calculate':
      return service.calculateAvailable(input.companyId, input.listingIds);
    case '/api/zero':
      return service.calculate(
        input.companyId,
        input.listingIds,
        true,
        input.allowPartial === true,
      );
    case '/api/proposals':
      if (input.listingVersion === undefined || input.previousManualQuantity === undefined)
        throw new InputError('Reload Inventory and review the current draft before saving.', 428);
      return service.edit(
        input.companyId,
        input.listingId,
        input.quantity,
        input.listingVersion,
        input.previousManualQuantity,
      );
    case '/api/pause':
      return service.pause(input.companyId, input.listingIds, input.paused, input.listingVersion);
    case '/api/items/keep-back':
      return service.setKeepBack(
        input.companyId,
        input.itemId,
        input.itemVersion,
        input.keepBackUnits,
      );
    case '/api/inventory/reservations':
      return service.inventoryReservations(input.companyId);
    case '/api/inventory/reservations/open':
      return service.openInventoryReservations(input.companyId);
    case '/api/items/keep-back/preview':
      return service.previewKeepBack(input.companyId, input.itemId);
    case '/api/automation':
      if (input.enabled === true)
        return service.automationReviews.enable(input.companyId, input.previewId, () =>
          service.automation(input.companyId, true),
        );
      return service.automation(input.companyId, input.enabled);
    case '/api/automation/preview':
      return service.automationReviews.preview(input.companyId);
    case '/api/automation/trial':
      return service.automationReviews.trial(input.companyId, input.previewId, input.listingId);
    case '/api/review':
      return service.prepareReview(input.companyId, input.listingIds);
    case '/api/review/discard':
      return service.discardReviewProposal(input.reviewId, input.listingId);
    case '/api/settings':
      if ('changes' in input) {
        if ('settings' in input) throw new InputError('Send either settings or the edited fields.');
        return service.changeSettings(input.changes);
      }
      return service.settings(input.settings);
    case '/api/mappings':
      return service.mapAndCalculate(input);
    case '/api/mappings/remove':
      if (input.listingVersion === undefined)
        throw new InputError(
          'Reload Inventory and review the current mapping before removing it.',
          428,
        );
      return service.remove(
        input.companyId,
        input.listingId,
        input.leaveRemoteStock,
        input.listingVersion,
      );
    case '/api/backup':
      return service.backup();
    case '/api/publish':
      if (input.positiveEdits !== undefined)
        throw new InputError(
          'Reload Inventory to review the current Tally sync action before publishing.',
          409,
        );
      return service.publish(input.reviewId, input.keepBackOverrides);
    default:
      throw new InputError('Route not found.', 404);
  }
}

async function sendAsset(response: ServerResponse, webRoot: string, path: string): Promise<void> {
  const root = resolve(webRoot);
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(path === '/' ? '/index.html' : path);
  } catch {
    throw new InputError('Invalid page address.');
  }
  const target = resolve(root, '.' + decodedPath);
  if (!target.startsWith(root + sep)) throw new InputError('Route not found.', 404);
  const content = await readFile(target);
  response.writeHead(200, {
    'Content-Type': contentTypes[extname(target)] ?? 'application/octet-stream',
  });
  response.end(content);
}

export function createApp(
  service: InventoryService,
  webRoot = resolve('dist/web'),
  runtime?: RuntimeControl,
  flipkart?: MarketplaceConnection,
  marketplaces?: MarketplaceService,
  hosted?: HostedWorkspace,
  odoo?: import('./odoo-service.js').OdooService,
) {
  return createServer(async (request, response) => {
    const started = Date.now();
    const requestId = randomUUID();
    response.setHeader('X-Request-Id', requestId);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    // Hosted HTML form submissions need their same-origin Origin header in browsers.
    response.setHeader('Referrer-Policy', hosted ? 'same-origin' : 'no-referrer');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.flixcart.com; connect-src 'self'; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'",
    );
    let path = '/';
    try {
      if (!hosted && !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(request.headers.host ?? ''))
        throw new InputError('Local access only.', 403);
      const url = new URL(request.url ?? '/', 'http://localhost');
      path = url.pathname;
      const access = hosted && (await hosted.handle(request, response, path, service));
      if (access === true) return;
      if (path.startsWith('/api/')) {
        if (path.startsWith('/api/marketplaces')) {
          if (!marketplaces)
            throw new InputError('Marketplace management is unavailable in this runtime.', 503);
          if (request.method === 'GET' && path === '/api/marketplaces')
            return sendJson(response, 200, await marketplaces.accounts(access?.role === 'viewer'));
          if (request.method === 'GET' && path === '/api/marketplaces/listings')
            return sendJson(response, 200, marketplaces.page(url.searchParams));
        }
        if (request.method === 'GET' && path === '/api/health' && runtime)
          return sendJson(response, 200, runtime.health);
        if (request.method === 'GET' && path === '/api/state')
          return sendJson(response, 200, service.snapshot());
        if (request.method === 'GET' && path === '/api/publish/progress') {
          const reviewId = url.searchParams.get('reviewId');
          if (!reviewId) throw new InputError('A review ID is required.');
          return sendJson(response, 200, service.publicationProgress(reviewId));
        }
        if (request.method === 'GET' && path === '/api/flipkart/connection') {
          if (!flipkart)
            throw new InputError('Flipkart connection is unavailable in this runtime.', 503);
          return sendJson(response, 200, await flipkart.status());
        }
        if (request.method === 'GET' && path === '/api/logs') {
          const log = url.searchParams.has('tail')
            ? await service.diagnostics.readTail()
            : service.logs();
          response.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          response.end(log);
          return;
        }
        if (request.method === 'GET' && path === '/api/documents/library')
          return sendJson(response, 200, service.store.documents.library());
        if (request.method === 'GET' && path === '/api/documents/download')
          return await documentDownload(service.store.documents, request, response);
        if (request.method !== 'POST') throw new InputError('Route not found.', 404);
        if (!hosted) requireDashboardRequest(request, path);
        if (path.startsWith('/api/returns/')) {
          if (!marketplaces) throw new InputError('Returns are unavailable in this runtime.', 503);
          if (path !== '/api/returns/saved' && (access?.role === 'viewer' || hosted?.readOnly))
            throw new InputError('Only an owner can refresh or edit returns.', 403);
          const body = await readJsonObject(request, 64_000);
          return sendJson(response, 200, await marketplaces.returnsCommand(path, body));
        }
        if (path.startsWith('/api/odoo/')) {
          if (
            !odoo ||
            (access?.role === 'viewer' &&
              path !== '/api/odoo/status' &&
              path !== '/api/odoo/orders')
          )
            throw new InputError('Odoo requires workspace owner access.', 403);
          const body = await readJsonObject(request, 12000);
          const action = path.slice('/api/odoo/'.length);
          const result = [
            'orders',
            'refresh-orders',
            'bill-ledgers',
            'save-bill-rule',
            'find-bill',
            'confirm-bill',
            'unlink-bill',
          ].includes(action)
            ? await odoo.orderMatching(action, body)
            : await odoo.command(action, body);
          return sendJson(response, 200, result);
        }
        if (path.startsWith('/api/documents/')) {
          if (path === '/api/documents/chunk') {
            if (!isDocumentChunk(request, path)) throw new InputError('Send a binary file chunk.');
            await receiveChunk(service.store.documents, request, access);
            return sendJson(response, 200, { ok: true });
          }
          const input = await readJsonObject(request);
          return sendJson(
            response,
            200,
            service.store.documents.command(path.slice('/api/documents/'.length), input, access),
          );
        }
        if (path === '/api/runtime/stop' && runtime) {
          requireRuntimeAuthorization(request, runtime.stopToken);
          await readJsonObject(request);
          response.once('finish', () => runtime.requestStop());
          return sendJson(response, 200, { stopping: true, instanceId: runtime.health.instanceId });
        }
        if (path.startsWith('/api/quotations/')) {
          const action = path.slice('/api/quotations/'.length);
          const limit = action === 'profile' ? 750_000 : action === 'save' ? 2_000_000 : 100_000;
          return sendJson(
            response,
            200,
            await service.store.quotations.command(
              action,
              await readJsonObject(request, limit),
              access,
            ),
          );
        }
        const input = await readJsonObject(request);
        if (path.startsWith('/api/billing/')) {
          if (!marketplaces)
            throw new InputError('Order matching is unavailable in this runtime.', 503);
          return sendJson(response, 200, await marketplaces.billingCommand(path, input));
        }
        const result = path.startsWith('/api/marketplaces/')
          ? await runMarketplaceCommand(marketplaces!, path, input)
          : path.startsWith('/api/flipkart/')
            ? marketplaces
              ? await marketplaces.runLegacyCommand(
                  (verify) => runFlipkartCommand(flipkart, path, input, verify),
                  path.slice('/api/flipkart/'.length),
                )
              : await runFlipkartCommand(flipkart, path, input)
            : await runCommand(service, path, input);
        service.log(path, `Completed in ${Date.now() - started} ms`, 'info', requestId);
        sendJson(response, 200, result);
        return;
      }
      if (request.method !== 'GET') throw new InputError('Route not found.', 404);
      await sendAsset(response, webRoot, path);
    } catch (error) {
      if (response.headersSent || response.destroyed) return;
      const missingAsset =
        !path.startsWith('/api/') &&
        error instanceof Error &&
        (error as NodeJS.ErrnoException).code === 'ENOENT';
      const expectedError = error instanceof InputError || error instanceof FlipkartConnectionError;
      const status = expectedError
        ? error.status
        : error instanceof FlipkartListingError
          ? 502
          : missingAsset
            ? 404
            : 500;
      let message: string;
      if (expectedError || error instanceof FlipkartListingError) message = error.message;
      else if (missingAsset) message = 'Page not found. Run the app build first.';
      else
        message = `The action could not be completed. Check Diagnostics with reference ${requestId}.`;
      // Credential transports/OS helpers must never leak raw payloads or nested causes to logs.
      if (path.startsWith('/api/flipkart/') || path.startsWith('/api/marketplaces'))
        service.log('flipkart-connection', `${status}: ${message}`, 'warning', requestId);
      else if (status >= 500) service.diagnostics.error(path, error, requestId);
      else service.log(path, `${status}: ${message}`, 'warning', requestId);
      sendJson(response, status, { error: message, requestId });
    }
  });
}
