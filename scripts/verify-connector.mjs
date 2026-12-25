import assert from 'node:assert/strict';
import { URL } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createWriteStream,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { get, request } from 'node:https';
import { createServer } from 'node:net';
import { createLocalProxy, createTallyFixture, generateCertificate } from './hosted-dev-tools.mjs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import process from 'node:process';
import { once } from 'node:events';
import { log } from 'node:console';
import { setTimeout as delay } from 'node:timers/promises';
import { TallyClient } from '../dist/src/adapters/tally.js';
import { startRuntime } from '../dist/src/server/runtime.js';
import { openAccess, provision } from '../dist/src/hosted/access.js';

const composeCheck = process.argv.includes('--compose');
if (composeCheck) {
  const engine = spawnSync('docker', ['info', '--format', '{{.OSType}}'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (engine.status !== 0 || engine.stdout.trim() !== 'linux') {
    throw new Error(
      'Start a local Docker engine in Linux container mode before running the Compose check.',
    );
  }
}
const root = mkdtempSync(join(tmpdir(), 'stockbridge-connector-check-'));
const artifact = resolve(
  process.argv.slice(2).find((arg) => !arg.startsWith('--')) ??
    'releases/Stockbridge-Connector.zip',
);
const workerFolder = join(root, 'extracted'),
  shop = join(root, 'workspace');
const pc = join(root, 'pc');
let companyOpen = true;
const tally = createTallyFixture(() => companyOpen);
const project = 'stockbridge-dev-check-' + randomBytes(8).toString('hex');
const checkEnv = join(root, 'shop.env');
const composeEnv = { ...process.env };
for (const name of [
  'SHOP_DOMAIN',
  'SHOP_PORT',
  'WORKSPACE_KEY_FILE',
  'MIGRATION_DIR',
  'STOCKBRIDGE_IMAGE',
  'STOCKBRIDGE_READ_ONLY',
])
  delete composeEnv[name];
function compose(args, input) {
  return execFileSync(
    'docker',
    [
      'compose',
      '-p',
      project,
      '--env-file',
      checkEnv,
      '-f',
      'deployment/hosted/compose.yaml',
      '-f',
      'deployment/hosted/compose.dev.yaml',
      ...args,
    ],
    {
      env: composeEnv,
      input,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit'],
      encoding: 'utf8',
    },
  );
}
let containerStarted = false;
let tls, runtime, worker;
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function stopWorker() {
  if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
  const done = once(worker, 'exit');
  worker.kill();
  await done;
}
try {
  for (const f of [workerFolder, shop, join(pc, 'Stockbridge Connector')])
    mkdirSync(f, { recursive: true });
  const key = join(root, 'tls.key'),
    cert = join(root, 'ca.pem');
  generateCertificate(key, cert);
  const port = await listen(tally);
  const endpoint = 'http://127.0.0.1:' + port + '/';
  const fixtureReader = new TallyClient(endpoint);
  const [company] = await fixtureReader.listCompanies();
  const [ledger] = await fixtureReader.listLedgers(company);
  assert.equal(ledger.name, 'Test seller');
  assert.deepEqual(
    await fixtureReader.readSalesBills(company, ledger.externalId, '2026-01-01', '2026-01-02'),
    [],
  );
  let containerPort;
  let polls = 0;
  tls = createLocalProxy(
    key,
    cert,
    () => containerPort ?? runtime.port,
    () => ++polls === 1,
  );
  const origin = 'https://127.0.0.1:' + (await listen(tls));
  const secret = join(root, 'secret');
  writeFileSync(secret, randomBytes(32));
  Object.assign(process.env, {
    STOCKBRIDGE_HOSTED_ORIGIN: origin,
    STOCKBRIDGE_SECRET_FILE: secret,
    STOCKBRIDGE_CONNECTOR_ZIP: artifact,
    STOCKBRIDGE_READ_ONLY: '1',
  });
  const password = randomBytes(18).toString('hex');
  async function startBackend(first) {
    if (!composeCheck) {
      if (first) {
        const access = openAccess(shop);
        provision(access, 'shop', password);
        provision(access, 'staff', password, { role: 'viewer' });
        access.close();
      }
      runtime = await startRuntime({ port: 0, dataDirectory: shop, loopbackOnly: true });
      return;
    }
    if (first) {
      const probe = createServer();
      containerPort = await listen(probe);
      await new Promise((done) => probe.close(done));
      const envPath = (p) => "'" + p.split(sep).join('/').replaceAll("'", "\\'") + "'";
      writeFileSync(
        checkEnv,
        [
          'STOCKBRIDGE_IMAGE=stockbridge:dev',
          'SHOP_DOMAIN=' + new URL(origin).host,
          'SHOP_PORT=' + containerPort,
          'WORKSPACE_KEY_FILE=' + envPath(secret),
          'MIGRATION_DIR=' + envPath(shop),
        ].join('\n'),
      );
      containerStarted = true;
    }
    compose(['up', first ? '--build' : '--force-recreate', '-d']);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      if (
        await api('/').then(
          (s) => typeof s === 'string' && s.includes('Sign in'),
          () => false,
        )
      ) {
        ready = true;
        break;
      }
      await delay(500);
    }
    if (!ready) throw new Error('The container did not serve the hosted login over HTTPS.');
    if (first)
      compose(
        [
          'exec',
          '-T',
          'stockbridge',
          'node',
          '--input-type=module',
          '-e',
          "import {openAccess,provision} from './dist/src/hosted/access.js'; import {readFileSync} from 'node:fs'; const db=openAccess('/workspace'); try { const password=readFileSync(0,'utf8'); provision(db,'shop',password); provision(db,'staff',password,{role:'viewer'}); } finally { db.close(); }",
        ],
        password,
      );
  }
  let cookie = '';
  await startBackend(true);
  await assert.rejects(api('/hosted/connector.zip'), /Sign in/);
  const env = {
    ...process.env,
    NODE_EXTRA_CA_CERTS: cert,
    STOCKBRIDGE_CONNECTOR_ALLOWED_ENDPOINT: endpoint,
  };
  function launch(command, profile) {
    return spawn(join(workerFolder, 'node.exe'), [join(workerFolder, 'connector.mjs'), command], {
      env: { ...env, LOCALAPPDATA: profile },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  async function api(path, body, form = false) {
    return new Promise((accept, reject) => {
      const data = body === undefined ? undefined : form ? body : JSON.stringify(body);
      const req = request(
        {
          hostname: '127.0.0.1',
          port: new URL(origin).port,
          ca: readFileSync(cert),
          method: data === undefined ? 'GET' : 'POST',
          path,
          headers: {
            host: new URL(origin).host,
            origin,
            cookie,
            'x-stockbridge-request': '1',
            'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
          },
        },
        (res) => {
          let result = '';
          res.on('data', (chunk) => {
            result += chunk;
          });
          res.on('end', () => {
            if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0];
            if (res.statusCode >= 400) reject(new Error(result));
            else
              accept(
                res.headers['content-type']?.includes('text/html')
                  ? result
                  : result
                    ? JSON.parse(result)
                    : null,
              );
          });
        },
      );
      req.on('error', reject);
      req.end(data);
    });
  }
  await api('/hosted/login', 'username=shop&password=' + password, true);
  assert.equal((await api('/api/health')).publishingEnabled, false);
  assert.match(await api('/'), /<script[^>]+src=/);
  const download = join(root, 'downloaded.zip');
  const response = await new Promise((accept, reject) => {
    get(
      origin + '/hosted/connector.zip',
      { ca: readFileSync(cert), headers: { cookie } },
      accept,
    ).on('error', reject);
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'application/zip');
  await pipeline(response, createWriteStream(download));
  const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  assert.equal(hash(download), hash(artifact));
  const entries = execFileSync('tar.exe', ['-tf', download], { encoding: 'utf8' }).split(/\r?\n/);
  for (const name of [
    'Install.cmd',
    'Install.ps1',
    'Control.ps1',
    'Restart.cmd',
    'Status.cmd',
    'Stop.cmd',
    'Logs.cmd',
    'Uninstall.cmd',
    'Stockbridge.Connector.exe',
    'node.exe',
    'connector.mjs',
    'LICENSE',
  ]) {
    assert.ok(entries.includes(name), `Windows Explorer needs ${name} at the ZIP root.`);
  }
  execFileSync('tar.exe', ['-xf', download, '-C', workerFolder]);
  assert.ok(
    existsSync(join(workerFolder, 'Install.cmd')) && existsSync(join(workerFolder, 'Install.ps1')),
  );
  const launcher = join(workerFolder, 'Stockbridge.Connector.exe');
  const image = readFileSync(launcher);
  // A Windows GUI executable starts without allocating a console for the task.
  const portableExecutableHeader = image.readUInt32LE(0x3c);
  const optionalHeader = portableExecutableHeader + 24;
  const subsystem = image.readUInt16LE(optionalHeader + 68);
  const windowsGui = 2;
  assert.equal(subsystem, windowsGui, 'Launcher must be a Windows application.');
  // Exercise double-click entry points without running the installer or operating on real tasks.
  const controls = join(root, 'Test controls');
  mkdirSync(controls);
  writeFileSync(join(controls, 'Install.ps1'), 'Write-Host "Setup $args"; exit 19');
  writeFileSync(
    join(controls, 'Control.ps1'),
    'param($Operation) Write-Host "Action $Operation"; exit 19',
  );
  for (const action of ['Install', 'Restart', 'Status', 'Stop', 'Logs', 'Uninstall']) {
    const script = readFileSync(join(workerFolder, action + '.cmd'), 'utf8');
    assert.ok(script.includes('title Stockbridge Tally Connector - ' + action));
    writeFileSync(join(controls, action + '.cmd'), script);
    const command = action + '.cmd' + (action === 'Install' ? ' -Reconnect' : '');
    const result = spawnSync('cmd.exe', ['/d', '/c', command], {
      cwd: controls,
      input: 'x\r\n',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    });
    assert.equal(result.status, 19, action + ' must preserve the failure result. ' + result.stderr);
    assert.ok(result.stdout.includes('Stockbridge Tally Connector - ' + action));
    const expected =
      action === 'Install'
        ? 'Setup -Reconnect'
        : action === 'Restart'
          ? 'Setup'
          : 'Action ' + action;
    assert.ok(result.stdout.includes(expected), result.stdout);
    assert.ok(result.stdout.includes('Press any key to close this window.'));
  }
  const installer = readFileSync(join(workerFolder, 'Install.ps1'), 'utf8');
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'RemoteSigned',
      '-File',
      resolve('scripts/verify-connector-controls.ps1'),
      '-Package',
      workerFolder,
    ],
    { windowsHide: true, stdio: 'inherit', timeout: 90000 },
  );
  assert.doesNotMatch(installer, /\bGet-Credential\b/i, 'Keep sign-in in the installer window.');
  assert.match(installer, /\bRead-Host\b[^\r\n]*-AsSecureString\b/i, 'Mask the password prompt.');
  async function register(profile) {
    const setup = launch('register', profile);
    let err = '';
    setup.stderr.on('data', (b) => {
      err += b;
    });
    const registered = once(setup, 'exit');
    setup.stdin.end(JSON.stringify({ origin, username: 'shop', password, endpoint }));
    assert.equal((await registered)[0], 0, err);
  }
  const failedStartup = spawnSync(launcher, ['run'], {
    env: { ...env, LOCALAPPDATA: pc },
    windowsHide: true,
    stdio: 'ignore',
    timeout: 15000,
  });
  assert.equal(failedStartup.status, 1, 'Propagate worker failure before registration.');
  await register(pc);
  function probeFromControl() {
    // Use the extracted runtime for the temporary profile. Setup loads functions only.
    return execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'RemoteSigned',
        '-Command',
        '. .\\Control.ps1 -Operation Setup; $node = (Resolve-Path .\\node.exe).Path; $helper = (Resolve-Path .\\connector.mjs).Path; Get-ConnectorResponse',
      ],
      {
        cwd: workerFolder,
        env: { ...env, LOCALAPPDATA: pc },
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
      },
    ).trim();
  }
  const probeWorker = (profile) =>
    spawnSync(join(workerFolder, 'node.exe'), [join(workerFolder, 'connector.mjs'), 'probe'], {
      env: { ...env, LOCALAPPDATA: profile },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
    });
  assert.equal(probeWorker(pc).status, 1);
  async function startWorker(profile = pc) {
    worker = spawn(launcher, ['run'], {
      env: { ...env, LOCALAPPDATA: profile },
      windowsHide: true,
      stdio: 'ignore',
    });
    for (let i = 0; i < 120; i++) {
      assert.equal(worker.exitCode, null, 'The background launcher exited before check-in.');
      if ((await api('/api/hosted')).online) return;
      await delay(250);
    }
    throw new Error('Installed connector did not check in.');
  }
  if (process.argv.includes('--browser')) {
    const { verifyHostedDashboard } = await import('./verify-hosted-browser.mjs');
    await verifyHostedDashboard({ origin, cert, endpoint, password, startWorker });
  } else {
    await api('/api/settings', { changes: { tallyUrl: endpoint } });
    const candidate = (await api('/api/hosted')).candidate;
    await api('/api/hosted/activate', { id: candidate.id, companies: ['fixture'] });
    await startWorker();
  }
  assert.ok(polls > 1, 'A temporary proxy challenge must not revoke the registration.');
  const refreshed = await api('/api/refresh', {});
  assert.ok(refreshed.items.some((i) => i.externalId === 'item' && i.physical === 12));
  assert.match(probeWorker(pc).stdout, /Workspace connected/);
  assert.equal(probeFromControl(), 'Workspace connected');
  const savedTime = refreshed.companies[0].lastSuccess;
  companyOpen = false;
  const unloaded = await api('/api/refresh', {});
  assert.equal(unloaded.companies[0].stockIssue, 'unloaded');
  assert.equal(unloaded.companies[0].lastSuccess, savedTime);
  assert.match(probeWorker(pc).stdout, /Workspace connected/);
  companyOpen = true;
  const reopened = await api('/api/refresh', {});
  assert.equal(reopened.companies[0].stockIssue, undefined);
  assert.notEqual(reopened.companies[0].lastSuccess, savedTime);
  await stopWorker();
  for (let i = 0; i < 20 && probeWorker(pc).status === 0; i++) await delay(100);
  assert.equal(probeWorker(pc).status, 1, 'Stopping the launcher must also stop its worker.');
  assert.equal(probeFromControl(), '');
  if (composeCheck) compose(['stop', 'stockbridge']);
  else await runtime.stop();
  cookie = '';
  await startBackend(false);
  await api('/hosted/login', 'username=shop&password=' + password, true);
  const offline = await api('/api/refresh', {});
  assert.equal(offline.connection.tally, 'not-checked');
  assert.equal(offline.connectorUnavailable, true);
  assert.match(offline.connection.message, /connector was unavailable/);
  assert.equal(offline.items.find((i) => i.externalId === 'item').physical, 12);
  await startWorker();
  const discovered = await api('/api/refresh', { discoveryOnly: true });
  assert.equal(discovered.connection.tally, 'online');
  assert.equal(discovered.connectorUnavailable, undefined);
  assert.equal(discovered.connection.nextPoll, offline.connection.nextPoll);
  assert.equal(discovered.companies[0].lastSuccess, offline.companies[0].lastSuccess);
  const recovered = await api('/api/inventory/refresh', {
    companyId: discovered.companies[0].id,
    background: true,
  });
  assert.equal(recovered.connection.tally, 'online');
  assert.notEqual(recovered.companies[0].lastSuccess, offline.companies[0].lastSuccess);
  assert.ok(recovered.refresh.backgroundId);
  const replacement = join(root, 'replacement-pc');
  mkdirSync(join(replacement, 'Stockbridge Connector'), { recursive: true });
  await register(replacement);
  const registered = await api('/api/hosted');
  assert.notEqual(registered.active.id, registered.candidate.id);
  assert.ok(registered.online);
  const oldWorkerExit = once(worker, 'exit', { signal: globalThis.AbortSignal.timeout(15000) });
  await api('/api/hosted/activate', { id: registered.candidate.id, companies: ['fixture'] });
  assert.equal((await oldWorkerExit)[0], 0);
  assert.equal(
    JSON.parse(readFileSync(join(pc, 'Stockbridge Connector', 'connection.json'), 'utf8')).revoked,
    true,
  );
  await startWorker(replacement);
  const replaced = await api('/api/refresh', {});
  assert.equal(replaced.connection.tally, 'online');
  assert.equal(replaced.items.find((i) => i.externalId === 'item').physical, 12);
  await api('/api/hosted/logout', {});
  await assert.rejects(api('/api/state'), /Sign in/);
  log(
    'Verified authenticated connector download, sign-in, approved Tally source, fixture stock, offline retention, restart, reconnection, computer replacement and sign-out.',
  );
} finally {
  await stopWorker();
  for (const s of [tls, tally])
    if (s?.listening) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  await runtime?.stop();
  if (containerStarted) compose(['down', '--volumes']);
  rmSync(root, { recursive: true, force: true });
}
