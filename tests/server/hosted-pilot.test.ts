import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { openAccess, provision, HostedCredentialProtector } from '../../src/hosted/access.js';
import { HostedBridge } from '../../src/hosted/bridge.js';
import {
  ConnectorUnavailableError,
  connectorProtocol,
  registrationEnded,
} from '../../src/shared/connector.js';
import { startRuntime } from '../../src/server/runtime.js';
import { TallyIdentityError } from '../../src/adapters/tally.js';
import { Store } from '../../src/server/store.js';
import { blankLine, blankQuotation, emptyProfile } from '../../src/shared/quotation.js';

test('only the authenticated dashboard and designated connector can reach a hosted workspace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stockbridge-hosted-test-'));

  const key = join(dir, 'key'),
    zip = join(dir, 'installer.zip');
  writeFileSync(key, randomBytes(32));
  writeFileSync(zip, 'installer fixture');
  const origin = 'https://pilot.example.test';
  const env = {
    STOCKBRIDGE_HOSTED_ORIGIN: origin,
    STOCKBRIDGE_SECRET_FILE: key,
    STOCKBRIDGE_CONNECTOR_ZIP: zip,
    STOCKBRIDGE_READ_ONLY: '1',
  };
  for (const [k, v] of Object.entries(env)) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => {
      if (old === undefined) delete process.env[k];
      else process.env[k] = old;
    });
  }
  const users = openAccess(dir);
  assert.equal(provision(users, 'shop', 'sample-password-123', { onlyIfMissing: true }), true);
  const runtime = await startRuntime({ port: 0, dataDirectory: dir });
  t.after(async () => {
    await runtime.stop();
    users.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{
      status: number;
      text: string;
      cookie?: string;
      referrerPolicy?: string;
      location?: string;
    }>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: runtime.port,
          path,
          method: body === undefined ? 'GET' : 'POST',
          headers: { host: 'pilot.example.test', ...headers },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (data) => chunks.push(data));
          res.on('end', () =>
            resolve({
              status: res.statusCode!,
              text: Buffer.concat(chunks).toString(),
              cookie: res.headers['set-cookie']?.[0],
              location: res.headers.location,
              referrerPolicy: res.headers['referrer-policy'] as string | undefined,
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  const signIn = await call('/');
  assert.match(signIn.text, /Sign in/);
  assert.match(signIn.text, /<form[^>]*action="\/"/);
  const oldSignIn = await call('/hosted/login');
  assert.equal(oldSignIn.status, 302);
  assert.equal(oldSignIn.location, '/');
  assert.equal(signIn.referrerPolicy, 'same-origin');
  assert.equal((await call('/api/state')).status, 401);
  const form = { origin, 'content-type': 'application/x-www-form-urlencoded' };
  const credentials = 'username=shop&password=sample-password-123';
  assert.equal(
    (await call('/', { ...form, origin: 'https://different.example' }, credentials)).status,
    403,
  );
  const rejected = await call('/', form, 'username=shop&password=wrong');
  assert.equal(rejected.status, 401);
  assert.equal(rejected.cookie, undefined);
  const login = await call('/', form, credentials);
  assert.equal(login.status, 303);
  assert.match(login.cookie!, /Secure; HttpOnly/);
  const headers = {
    cookie: login.cookie!.split(';')[0],
    origin,
    'content-type': 'application/json',
    'x-stockbridge-request': '1',
  };
  assert.equal(JSON.parse((await call('/api/state', headers)).text).hosted, true);
  // Staff provisioning leaves the original owner session and other viewers alone.
  provision(users, 'priya', 'viewer-password-123', { role: 'viewer' });
  provision(users, 'ravi', 'another-password-123', { role: 'viewer' });
  assert.throws(() => provision(users, 'shop', 'viewer-password-123', { role: 'viewer' }), /owner/);
  assert.throws(() => provision(users, 'priya', 'owner-password-123'), /viewer/);
  const staff = await call('/', form, 'username=priya&password=viewer-password-123');
  const viewer = { ...headers, cookie: staff.cookie!.split(';')[0] };
  const phoneLogin = await call('/', form, 'username=priya&password=viewer-password-123');
  const phone = { ...headers, cookie: phoneLogin.cookie!.split(';')[0] };
  assert.notEqual(phone.cookie, viewer.cookie);
  assert.equal(JSON.parse((await call('/api/state', phone)).text).viewer, true);
  assert.equal((await call('/api/hosted/logout', phone, '{}')).status, 200);
  assert.equal((await call('/api/state', phone)).status, 401);
  const second = await call('/', form, 'username=ravi&password=another-password-123');
  const other = { ...headers, cookie: second.cookie!.split(';')[0] };
  assert.equal(JSON.parse((await call('/api/state', viewer)).text).viewer, true);
  assert.equal(JSON.parse((await call('/api/state', headers)).text).viewer, undefined);
  assert.equal((await call('/api/odoo/status', viewer, '{}')).status, 200);
  for (const action of ['link', 'connect', 'disconnect', 'sync', 'preview', 'deducted', 'publish'])
    assert.equal((await call('/api/odoo/' + action, viewer, '{}')).status, 403);
  const progress = '/api/publish/progress?reviewId=inactive';
  assert.equal((await call(progress)).status, 401);
  assert.equal((await call(progress, viewer)).status, 403);
  assert.equal((await call(progress, headers)).text, 'null');
  // Documents belong to the entire shop, even before the first Tally connection.
  const library = '/api/documents/library';
  assert.equal((await call(library)).status, 401);
  assert.deepEqual(JSON.parse((await call(library, viewer)).text).entries, []);
  const start = await call(
    '/api/documents/start',
    headers,
    JSON.stringify({ parentId: null, name: 'sample.txt', size: 4 }),
  );
  assert.equal(start.status, 200);
  const upload = JSON.parse(start.text);
  const chunk = '/api/documents/chunk?id=' + upload.id + '&offset=0';
  const binary = { 'content-type': 'application/octet-stream' };
  assert.equal((await call(chunk, { ...viewer, ...binary }, 'text')).status, 403);
  assert.equal(
    (await call(chunk, { ...headers, ...binary, origin: 'https://different.example' }, 'text'))
      .status,
    403,
  );
  assert.equal((await call('/api/settings', { ...headers, ...binary }, 'text')).status, 403);
  assert.equal((await call(chunk, { ...headers, ...binary }, 'text')).status, 200);
  const fileUrl = '/api/documents/download?id=' + upload.id;
  assert.equal((await call(fileUrl, viewer)).status, 404);
  assert.equal((await call('/api/documents/finish', headers, start.text)).status, 200);
  const savedFile = JSON.parse((await call(library, viewer)).text).entries[0];
  assert.equal(savedFile.name, 'sample.txt');
  assert.equal(savedFile.createdBy, 'shop');
  assert.equal((await call(fileUrl, viewer)).text, 'text');
  assert.equal((await call(fileUrl)).status, 401);
  assert.equal(
    (await call('/api/documents/delete', viewer, JSON.stringify({ ...upload, version: 0 }))).status,
    403,
  );
  assert.equal((await call(fileUrl, other)).text, 'text');
  assert.equal(
    (await call('/api/documents/delete', headers, JSON.stringify({ ...upload, version: 0 })))
      .status,
    200,
  );
  assert.equal((await call(fileUrl, viewer)).status, 404);
  await t.test('Viewers can add folders and upload only under their own login', async () => {
    const post = async (user: typeof headers, action: string, body: object, status = 200) => {
      const result = await call('/api/documents/' + action, user, JSON.stringify(body));
      assert.equal(result.status, status, action);
      return JSON.parse(result.text);
    };
    const root = await post(viewer, 'folder', { name: 'Bills', parentId: null, createdBy: 'shop' });
    const folder = await post(other, 'folder', { name: '2026', parentId: root.id });
    const input = {
      name: 'Report.txt',
      parentId: folder.id,
      size: 4,
      createdBy: 'shop',
      role: 'owner',
    };
    const pending = await post(viewer, 'start', input);
    const send = (user: typeof headers, id: string) =>
      call('/api/documents/chunk?id=' + id + '&offset=0', { ...user, ...binary }, 'data');
    for (const user of [other, headers]) {
      assert.equal((await send(user, pending.id)).status, 403);
      await post(user, 'cancel', pending, 403);
    }
    assert.equal((await send(viewer, pending.id)).status, 200);
    await post(other, 'finish', pending, 403);
    const first = await post(viewer, 'finish', pending);
    assert.equal(first.createdBy, 'priya');
    const duplicate = await post(other, 'start', input);
    assert.equal((await send(other, duplicate.id)).status, 200);
    const secondFile = await post(other, 'finish', duplicate);
    assert.equal(secondFile.name, 'Report (2).txt');
    assert.equal(secondFile.createdBy, 'ravi');
    const cancelled = await post(viewer, 'start', { ...input, parentId: null });
    await post(viewer, 'cancel', cancelled);
    await post(viewer, 'finish', cancelled, 404);
    for (const entry of [first, root])
      for (const action of ['rename', 'move', 'delete'])
        await post(
          viewer,
          action,
          { ...entry, version: 0, name: 'Other.txt', parentId: null },
          403,
        );
    await post(headers, 'rename', { ...first, name: 'Reviewed.txt' });
    await post(headers, 'move', { ...first, version: 1, parentId: null });
    const entries = JSON.parse((await call(library, other)).text).entries;
    const creator = (id: string) =>
      entries.find((entry: { id: string }) => entry.id === id).createdBy;
    assert.equal(creator(root.id), 'priya');
    assert.equal(creator(folder.id), 'ravi');
    assert.equal(creator(first.id), 'priya');
    assert.equal(creator(secondFile.id), 'ravi');
  });
  for (const path of [
    '/api/documents/move',
    '/api/documents/rename',
    '/api/refresh',
    '/api/inventory/reservations',
    '/api/inventory/reservations/open',
    '/api/publish',
    '/api/marketplaces/apply',
    '/api/marketplaces/refresh',
    '/api/hosted/activate',
    '/api/settings',
    '/api/backup',
    '/api/runtime/stop',
    '/api/quotations/profile',
    '/api/quotations/delete-draft',
    '/api/billing/tracked-refresh',
    '/api/new-action',
  ]) {
    assert.equal((await call(path, viewer, '{}')).status, 403, path);
  }
  assert.equal(
    (
      await call(
        '/connector/register',
        viewer,
        JSON.stringify({ username: 'priya', password: 'viewer-password-123' }),
      )
    ).status,
    403,
  );
  assert.equal((await call('/api/marketplaces', viewer)).status, 200);
  assert.equal((await call('/hosted/connector.zip', viewer)).status, 403);
  provision(users, 'priya', 'new-viewer-password', { role: 'viewer' });
  assert.equal((await call('/api/state', viewer)).status, 401);
  assert.equal((await call('/api/state', other)).status, 200);
  const oldSignedIn = await call('/hosted/login', headers);
  assert.equal(oldSignedIn.status, 302);
  assert.equal(oldSignedIn.location, '/');
  assert.equal(JSON.parse((await call('/api/health', headers)).text).publishingEnabled, false);
  assert.equal(
    (await call('/api/hosted/activate', { ...headers, origin: 'https://different.example' }, '{}'))
      .status,
    403,
  );
  const token = randomBytes(32).toString('hex');
  const company = { externalId: 'guid-A', name: 'Shop' };
  assert.equal(
    (
      await call(
        '/connector/register',
        { 'content-type': 'application/json' },
        JSON.stringify({
          username: 'shop',
          password: 'sample-password-123',
          protocol: 1,
          label: 'Office PC',
          companies: [company],
          token,
        }),
      )
    ).status,
    200,
  );
  assert.equal((await call('/api/state', { authorization: 'Bearer ' + token })).status, 401);
  const status = JSON.parse((await call('/api/hosted', headers)).text);
  assert.equal(status.active, null);
  const snapshot = async () => JSON.parse((await call('/api/state', headers)).text);
  assert.equal((await snapshot()).needsComputer, true);
  assert.equal(
    (
      await call(
        '/api/hosted/activate',
        headers,
        JSON.stringify({ id: status.candidate.id, companies: [company.externalId] }),
      )
    ).status,
    200,
  );
  const activated = await snapshot();
  assert.equal(activated.needsComputer, false);
  assert.equal(activated.connectorStatus, 'offline');
  // Simulate a balance already imported from the original PC.
  const store = new Store(join(dir, 'live.sqlite'), 'live');
  try {
    const companyId = 'tally:' + company.externalId;
    const at = new Date().toISOString();
    await t.test('Viewers and the read-only owner can browse saved returns only', async () => {
      const id = 'shop-returns';
      store.updateMarketplace((market, state) => {
        state.accounts.push({ id, name: id, marketplace: 'flipkart', status: 'not-connected' });
        market.accounts.push({ id, name: id, sellerId: null, lastRefreshedAt: null });
      });
      const lastCheck = { from: '2026-12-01', to: '2026-12-10', checkedAt: at };
      store.returns.write(id, null, { items: [], lastCheck });
      const body = JSON.stringify({ accountId: id });
      for (const session of [other, headers]) {
        const saved = await call('/api/returns/saved', session, body);
        assert.equal(saved.status, 200);
        assert.deepEqual(JSON.parse(saved.text), { items: [], lastCheck });
        for (const action of ['refresh', 'save'])
          assert.equal((await call('/api/returns/' + action, session, body)).status, 403);
      }
    });
    store.update((s) => {
      s.connection.tally = 'online';
      s.connection.lastChecked = at;
      s.companies.push({
        id: companyId,
        name: company.name,
        automation: false,
        source: 'tally',
        lastSuccess: at,
      });
      s.items.push({
        id: 'item',
        companyId,
        externalId: 'item',
        name: 'Tyre',
        brand: '',
        unit: 'nos',
        physical: 12,
        keepBackUnits: 0,
        lowStockThreshold: 5,
        observedAt: at,
        version: 3,
      });
    });
    await t.test(
      'signed-in staff issue only their own quotations and keep the original creator',
      async () => {
        const login = await call('/', form, 'username=priya&password=new-viewer-password');
        const priya = { ...headers, cookie: login.cookie!.split(';')[0] };
        const quote = async (
          session: typeof headers,
          action: string,
          input: object,
          status = 200,
        ) => {
          const result = await call(
            '/api/quotations/' + action,
            session,
            JSON.stringify({ companyId, ...input }),
          );
          assert.equal(result.status, status, action + ' ' + result.text.slice(0, 100));
          return JSON.parse(result.text);
        };
        const id = 'staff-offer';
        await quote(priya, 'new', { id }, 400);
        await quote(headers, 'profile', { version: 0, profile: { ...emptyProfile, name: 'Shop' } });
        const draft = await quote(priya, 'new', { id, createdBy: 'shop', role: 'owner' });
        assert.equal(draft.createdBy, 'priya');
        assert.equal((await quote(priya, 'new', { id })).number, draft.number);
        assert.equal((await quote(other, 'open', { id })).isCreator, false);
        await quote(other, 'new', { id }, 409);
        await quote(other, 'new', { id: 'copied', copyFrom: id }, 403);
        const details = { ...blankQuotation(''), lines: [{ ...blankLine('Tyre'), price: '5000' }] };
        await quote(priya, 'save', { id, version: 0, details });
        await quote(headers, 'save', { id, version: 1, details: { ...details, party: 'Buyer' } });
        const { key, pdf } = await quote(priya, 'preview', { id, version: 2 });
        for (const action of ['save', 'preview', 'issue'])
          await quote(
            other,
            action,
            { id, version: 2, key, details, isCreator: true, createdBy: 'ravi' },
            403,
          );
        await quote(priya, 'delete-draft', { id, version: 2 }, 403);
        const issued = await quote(priya, 'issue', { id, version: 2, key });
        assert.equal(issued.createdBy, 'priya');
        assert.equal(issued.issued, true);
        await quote(priya, 'issue', { id, version: 2, key });
        assert.equal((await quote(other, 'issued-pdf', { id })).pdf, pdf);
        const copy = await quote(other, 'new', { id: 'copied', copyFrom: id });
        assert.equal(copy.createdBy, 'ravi');
        assert.equal(copy.details.party, 'Buyer');
        const ownerDraft = await quote(headers, 'new', { id: 'owner' });
        assert.equal(ownerDraft.createdBy, 'shop');
        await quote(priya, 'save', { id: 'owner', version: 0, details }, 403);
        const { history } = await quote(priya, 'home', {});
        assert.deepEqual(
          history.map((row: { createdBy: string }) => row.createdBy),
          ['shop', 'ravi', 'priya'],
        );
        await quote(headers, 'delete-draft', { id: copy.id, version: 0 });
      },
    );
    const replacement = new HostedBridge(users);
    const expiring = randomBytes(32).toString('hex');
    let now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now);
    replacement.register(expiring, 'Pending PC', [company]);
    const pendingId = replacement.status().candidate!.id;
    const poll = () =>
      call(
        '/connector/poll',
        { 'content-type': 'application/json', authorization: 'Bearer ' + expiring },
        JSON.stringify({ protocol: connectorProtocol }),
      );
    now += 15 * 60_000 - 1;
    assert.equal((await poll()).status, 409);
    assert.equal(replacement.status().candidate?.id, pendingId);
    now++;
    const ended = await poll();
    assert.equal(ended.status, 401);
    assert.equal(JSON.parse(ended.text).error, registrationEnded);
    assert.equal(replacement.status().candidate, null);
    const expired = await call(
      '/api/hosted/activate',
      headers,
      JSON.stringify({ id: pendingId, companies: [company.externalId] }),
    );
    assert.equal(expired.status, 409);
    assert.match(JSON.parse(expired.text).error, /expired.*Install\.cmd -Reconnect.*15 minutes/);
    assert.doesNotThrow(() => replacement.authorized(token));
    assert.equal(store.read().items[0].observedAt, at);
    clock.mock.restore();
    replacement.register(randomBytes(32).toString('hex'), 'Replacement PC', [company]);
    const candidateId = replacement.status().candidate!.id;
    const activate = (companies: string[]) =>
      call('/api/hosted/activate', headers, JSON.stringify({ id: candidateId, companies }));
    assert.equal((await activate([])).status, 409);
    assert.equal(store.read().items[0].observedAt, at);
    assert.equal((await activate([company.externalId])).status, 200);
    const replaced = store.read();
    assert.equal(replaced.connection.tally, 'not-checked');
    assert.equal(replaced.companies[0].lastSuccess, null);
    assert.equal(replaced.items[0].physical, 12);
    assert.equal(replaced.items[0].observedAt, null);
    assert.equal(replaced.items[0].version, 4);
  } finally {
    store.close();
  }
  assert.equal((await call('/hosted/connector.zip', headers)).text, 'installer fixture');
  assert.equal(
    provision(users, 'developer', 'ignored-password-123', { onlyIfMissing: true }),
    false,
  );
  assert.equal((await call('/api/state', headers)).status, 200);
  assert.equal((await call('/', form, credentials)).status, 303);
  provision(users, 'shop', 'reset-password-123');
  assert.equal((await call('/api/state', headers)).status, 401);
});

test('an idle poll timeout does not extend the last contact from a powered-off PC', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stockbridge-idle-poll-'));
  const db = openAccess(dir);
  const bridge = new HostedBridge(db);
  t.after(() => {
    bridge.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const token = randomBytes(32).toString('hex');
  bridge.register(token, 'Shop PC', [{ name: 'Alpha', externalId: 'A' }]);
  bridge.activate(bridge.status().candidate!.id, ['A'], []);

  const contact = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: contact });
  const poll = bridge.poll(token, connectorProtocol);
  assert.equal(bridge.status().lastSeen, contact);
  // The PC powers off while the server waits for a job. No further request arrives.
  t.mock.timers.tick(8_000);
  assert.equal(await poll, null);
  t.mock.timers.tick(22_000);
  const { lastSeen, online } = bridge.status();
  assert.deepEqual({ lastSeen, online }, { lastSeen: contact, online: false });
  const reader = bridge.reader('http://127.0.0.1:9000');
  await assert.rejects(reader.listCompanies(), ConnectorUnavailableError);
});

test('Tally reads, including billing, are scoped to the selected computer and company', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'stockbridge-bridge-test-'));
  const db = openAccess(dir),
    bridge = new HostedBridge(db);
  t.after(() => {
    bridge.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const a = { name: 'Alpha', externalId: 'A' },
    b = { name: 'Beta', externalId: 'B' };
  const token = randomBytes(32).toString('hex'),
    next = randomBytes(32).toString('hex');
  bridge.register(token, 'PC A', [a, b]);
  bridge.activate(bridge.status().candidate!.id, ['A'], []);
  const reader = bridge.reader('http://127.0.0.1:9000');
  await assert.rejects(reader.listCompanies(), ConnectorUnavailableError);
  await assert.rejects(reader.readStock(a), /unavailable/);
  let poll = bridge.poll(token, 1);
  const discovery = reader.listCompanies();
  let job = await poll;
  assert.equal(job?.read.kind, 'companies');
  bridge.finish(token, job!.id, [a, b], undefined, false);
  assert.deepEqual(await discovery, [a]);
  // A recent heartbeat can outlast the connector. Neither timeout proves Tally failed.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const unsent = assert.rejects(reader.listCompanies(), ConnectorUnavailableError);
  t.mock.timers.tick(60_000);
  await unsent;
  const sent = assert.rejects(reader.listCompanies(), ConnectorUnavailableError);
  assert.equal((await bridge.poll(token, 1))?.read.kind, 'companies');
  t.mock.timers.tick(60_000);
  await sent;
  t.mock.timers.reset();
  await assert.rejects(reader.readStock(b), TallyIdentityError);
  const bills = reader.readSalesBills(a, 'ledger', '2026-12-01', '2026-12-10');
  job = await bridge.poll(token, 1);
  assert.equal(job?.read.kind, 'bills');
  bridge.finish(token, job!.id, [], undefined, false);
  assert.deepEqual(await bills, []);
  const activeRead = reader.readStock(a);
  await bridge.poll(token, 1);
  bridge.register(next, 'PC B', [b]);
  const pendingId = bridge.status().candidate!.id;
  assert.throws(
    () =>
      bridge.register(randomBytes(32).toString('hex'), 'Other PC', [a], () => {
        assert.equal(db.isTransaction, true);
        throw new Error('Registration denied');
      }),
    /Registration denied/,
  );
  assert.equal(bridge.status().candidate!.id, pendingId);
  assert.throws(() => bridge.activate(bridge.status().candidate!.id, ['B'], ['A']), /existing/);
  bridge.register(next, 'Replacement', [a]);
  bridge.activate(bridge.status().candidate!.id, ['A'], ['A']);
  await assert.rejects(activeRead, TallyIdentityError);
  await assert.rejects(bridge.poll(token, 1), /not registered/);
  await assert.rejects(bridge.poll(next, 0), /current Windows/);
  assert.equal(bridge.status().needsUpdate, true);
  poll = bridge.poll(next, 1);
  const stock = reader.readStock(a);
  job = await poll;
  bridge.finish(
    next,
    job!.id,
    [{ externalId: 'item', name: 'Tyre', unit: 'pcs', physical: 12 }],
    undefined,
    false,
  );
  assert.equal((await stock)[0].physical, 12);
});
test('hosted marketplace credentials are bound to both the shop secret and seller context', async () => {
  const protector = new HostedCredentialProtector(randomBytes(32));
  const context = Buffer.from('seller-A');
  const value = Buffer.from('fixture credential');
  const encrypted = await protector.protect(value, context);
  assert.deepEqual(await protector.unprotect(encrypted, context), value);
  await assert.rejects(protector.unprotect(encrypted, Buffer.from('seller-B')));
  await assert.rejects(
    new HostedCredentialProtector(randomBytes(32)).unprotect(encrypted, context),
  );
});
