import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HostedBridge } from './bridge.js';
import { HostedCredentialProtector, openAccess, WorkspaceLogin } from './access.js';
import { ProtectedFlipkartCredentialStore } from '../server/flipkart-credentials.js';
import { InputError } from '../server/validation.js';
import type { InventoryService } from '../server/service.js';
import { readJsonObject, sendJson } from '../server/http.js';
import { isDocumentChunk } from '../server/document-http.js';
import { connectorProtocol } from '../shared/connector.js';
import { CutoverReview } from './cutover.js';
import { invalidateTallyObservations } from '../server/settings.js';
import { signInPage } from './sign-in-page.js';

// These endpoints return saved data. Several read operations accept POST search criteria.
const viewerGet = new Set([
  '/api/documents/library',
  '/api/documents/download',
  '/api/health',
  '/api/hosted',
  '/api/marketplaces',
  '/api/marketplaces/listings',
  '/api/logs',
]);
const viewerPost = new Set([
  '/api/odoo/status',
  '/api/odoo/orders',
  '/api/hosted/logout',
  '/api/billing/workspace',
  '/api/returns/saved',
  '/api/billing/pending/saved',
  '/api/billing/tracked-page',
  '/api/quotations/home',
  '/api/quotations/open',
  '/api/quotations/issued-pdf',
]);

// The services check who started each upload or draft before changing it.
const viewerWrites = new Set([
  '/api/documents/folder',
  '/api/documents/start',
  '/api/documents/chunk',
  '/api/documents/finish',
  '/api/documents/cancel',
  '/api/quotations/new',
  '/api/quotations/save',
  '/api/quotations/preview',
  '/api/quotations/issue',
]);

export class HostedWorkspace {
  readonly origin: URL;
  readonly readOnly = process.env.STOCKBRIDGE_READ_ONLY === '1';
  private readonly db;
  private readonly login: WorkspaceLogin;
  readonly bridge: HostedBridge;
  readonly protector: HostedCredentialProtector;
  private readonly cutover = new CutoverReview();
  constructor(
    origin: string,
    directory: string,
    keyFile: string,
    private readonly installer: string,
  ) {
    this.origin = new URL(origin);
    if (this.origin.protocol !== 'https:' || this.origin.origin !== origin)
      throw new Error('Set the exact public HTTPS workspace origin.');
    this.protector = new HostedCredentialProtector(readFileSync(keyFile));
    if (!statSync(installer).isFile())
      throw new Error('Install the connector download before starting the workspace.');
    this.db = openAccess(directory);
    this.login = new WorkspaceLogin(this.db);
    this.bridge = new HostedBridge(this.db);
  }
  credentials = (dir: string) => new ProtectedFlipkartCredentialStore(dir, this.protector);
  close() {
    this.bridge.close();
    this.db.close();
  }
  async handle(req: IncomingMessage, res: ServerResponse, path: string, service: InventoryService) {
    if (req.headers.host !== this.origin.host) throw new InputError('Unknown workspace.', 403);
    if (req.headers.origin && req.headers.origin !== this.origin.origin)
      throw new InputError('Unknown page origin.', 403);
    res.setHeader('Cache-Control', 'no-store');
    // A phone requesting the desktop site can revisit an older form's original URL.
    if (path === '/hosted/login' && req.method === 'GET') {
      res.writeHead(302, { Location: '/' });
      res.end();
      return true;
    }
    if ((path === '/' || path === '/hosted/login') && req.method === 'POST') {
      if (
        req.headers.origin !== this.origin.origin ||
        !req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')
      )
        throw new InputError('Use the workspace sign-in page.', 403);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4096) throw new InputError('Sign-in request too large.', 413);
        chunks.push(chunk);
      }
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      let token: string;
      try {
        token = this.login.issue(this.login.verify(form.get('username'), form.get('password')));
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        res.writeHead(error.status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(signInPage(error.message));
        return true;
      }
      res.setHeader(
        'Set-Cookie',
        '__Host-stockbridge=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict',
      );
      res.writeHead(303, { Location: '/' });
      res.end();
      return true;
    }
    if (path.startsWith('/connector/') && req.method === 'POST') {
      if (!req.headers['content-type']?.startsWith('application/json'))
        throw new InputError('JSON required.');
      const token = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
      if (path !== '/connector/register') this.bridge.authorized(token);
      const body = await readJsonObject(
        req,
        path === '/connector/result' ? 20 * 1024 * 1024 : 128 * 1024,
      );
      if (path === '/connector/register') {
        this.bridge.register(body.token, body.label, body.companies, () => {
          if (this.login.verify(body.username, body.password).role !== 'owner')
            throw new InputError('The workspace owner must register the Tally computer.', 403);
          if (body.protocol !== connectorProtocol)
            throw new InputError('Install the current connector.', 426);
        });
      } else if (path === '/connector/poll') {
        sendJson(res, 200, { job: await this.bridge.poll(token, body.protocol) });
        return true;
      } else if (path === '/connector/result') {
        this.bridge.finish(token, body.id, body.rows, body.error, body.identity);
      } else throw new InputError('Unknown connector action.', 404);
      sendJson(res, 200, { ok: true });
      return true;
    }
    const session = this.login.session(req.headers.cookie);
    if (!session) {
      if (req.method === 'GET' && path === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(signInPage());
        return true;
      }
      res.setHeader('X-Stockbridge-Sign-In', 'required');
      throw new InputError('Sign in to this workspace.', 401);
    }
    if (
      req.method === 'POST' &&
      (req.headers.origin !== this.origin.origin ||
        req.headers['x-stockbridge-request'] !== '1' ||
        (!req.headers['content-type']?.startsWith('application/json') &&
          !isDocumentChunk(req, path)))
    )
      throw new InputError('Use the signed-in dashboard.', 403);
    const { role } = session;
    if (role === 'viewer') {
      if (path === '/api/state' && req.method === 'GET') {
        sendJson(res, 200, { ...service.snapshot(), viewer: true, publishingEnabled: false });
        return true;
      }
      if (
        (path.startsWith('/api/') || path.startsWith('/hosted/')) &&
        !(req.method === 'GET' && viewerGet.has(path)) &&
        !(req.method === 'POST' && (viewerPost.has(path) || viewerWrites.has(path)))
      )
        throw new InputError('Only the workspace owner can do this.', 403);
    }
    if (path === '/api/runtime/stop') throw new InputError('Provider access required.', 403);
    if (path === '/hosted/connector.zip' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="Stockbridge-Connector.zip"',
      });
      await pipeline(createReadStream(this.installer), res);
      return true;
    }
    if (path === '/api/hosted' && req.method === 'GET') {
      sendJson(res, 200, { ...this.bridge.status(), cutover: !!service.store.cutoverManifest() });
      return true;
    }
    if (path.startsWith('/api/hosted/') && req.method === 'POST') {
      const body = await readJsonObject(req);
      switch (path) {
        case '/api/hosted/activate': {
          const state = service.store.read();
          const required = state.companies
            .filter(
              (c) =>
                c.source === 'tally' &&
                (c.lastSuccess || state.items.some((i) => i.companyId === c.id)),
            )
            .map((c) => c.id.slice(6));
          this.bridge.activate(body.id, body.companies, required, () => {
            service.store.update((snapshot) =>
              invalidateTallyObservations(snapshot, 'Tally computer designated. Refresh required.'),
            );
            this.cutover.invalidate();
            service.tallySourceChanged();
          });
          break;
        }
        case '/api/hosted/logout':
          this.login.logout(req.headers.cookie);
          res.setHeader(
            'Set-Cookie',
            '__Host-stockbridge=; Max-Age=0; Secure; HttpOnly; SameSite=Strict; Path=/',
          );
          break;
        case '/api/hosted/cutover':
          sendJson(res, 200, await this.cutover.preview(service));
          return true;
        case '/api/hosted/confirm':
          if (this.readOnly)
            throw new InputError('This rehearsal workspace cannot resume publishing.', 409);
          await this.cutover.confirm(service, body.id);
          break;
        default:
          throw new InputError('Unknown action.', 404);
      }
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (
      req.method === 'POST' &&
      (role !== 'viewer' || viewerWrites.has(path)) &&
      service.store.cutoverManifest() &&
      ![
        '/api/returns/saved',
        '/api/refresh',
        '/api/inventory/refresh',
        '/api/marketplaces/refresh',
        '/api/marketplaces/connection',
        '/api/flipkart/connect',
        '/api/flipkart/save',
        '/api/flipkart/check',
      ].includes(path)
    )
      throw new InputError(
        'Finish the hosted migration review before editing this workspace.',
        409,
      );
    return session;
  }
}
export function hostedFromEnvironment(directory: string, appRoot: string) {
  const origin = process.env.STOCKBRIDGE_HOSTED_ORIGIN;
  return origin
    ? new HostedWorkspace(
        origin,
        directory,
        process.env.STOCKBRIDGE_SECRET_FILE ?? '/run/secrets/workspace_key',
        process.env.STOCKBRIDGE_CONNECTOR_ZIP ?? join(appRoot, 'connector.zip'),
      )
    : undefined;
}
