import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { log } from 'node:console';
import {
  certificatePin,
  createLocalProxy,
  createTallyFixture,
  generateCertificate,
} from './hosted-dev-tools.mjs';

const root = resolve('.cache/hosted-dev');
const nativeData = join(root, 'native-workspace');
const pem = join(root, 'localhost.pem');
const key = join(root, 'localhost.key');
const secret = join(root, 'workspace.key');
const origin = 'https://127.0.0.1:18443';
const connector = resolve('releases/Stockbridge-Connector.zip');

function prepare() {
  mkdirSync(join(root, 'imports'), { recursive: true });
  if (!existsSync(secret)) writeFileSync(secret, randomBytes(32), { flag: 'wx', mode: 0o600 });
  if (
    !existsSync(pem) ||
    !existsSync(key) ||
    Date.parse(new X509Certificate(readFileSync(pem)).validTo) < Date.now() + 86400000
  ) {
    generateCertificate(key, pem);
  }
  log(
    'Prepared the local shop key, imports folder and loopback HTTPS certificate under .cache/hosted-dev.',
  );
}

async function serve(native) {
  const fixture = createTallyFixture();
  const proxy = createLocalProxy(key, pem, () => 18431);
  let runtime;
  const close = async () => {
    for (const server of [proxy, fixture]) {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      }
    }
    await runtime?.stop();
  };
  try {
    fixture.listen(19000, '127.0.0.1');
    await once(fixture, 'listening');
    if (native) {
      Object.assign(process.env, {
        STOCKBRIDGE_HOSTED_ORIGIN: origin,
        STOCKBRIDGE_SECRET_FILE: secret,
        STOCKBRIDGE_READ_ONLY: '1',
        STOCKBRIDGE_CONNECTOR_ZIP: connector,
      });
      const { startRuntime } = await import('../dist/src/server/runtime.js');
      runtime = await startRuntime({ port: 18431, dataDirectory: nativeData, loopbackOnly: true });
    }
    proxy.listen(18443, '127.0.0.1');
    await once(proxy, 'listening');
    log(
      'Development shop: ' +
        origin +
        ' · Simulated Tally: http://127.0.0.1:19000 · Ctrl+C to stop.',
    );
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  } catch (error) {
    await close();
    throw error;
  }
}

switch (process.argv[2]) {
  case 'prepare':
    prepare();
    break;
  case 'serve':
    await serve(false);
    break;
  case 'native':
    await serve(true);
    break;
  case 'browser': {
    const programs = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    const browser = programs
      .flatMap((base) => [
        join(base, 'Google/Chrome/Application/chrome.exe'),
        join(base, 'Microsoft/Edge/Application/msedge.exe'),
      ])
      .find((exe) => existsSync(exe));
    if (!browser) throw new Error('Install Chrome or Edge for the local HTTPS dashboard.');
    const pin = certificatePin(pem);
    const child = spawn(
      browser,
      [
        '--user-data-dir=' + join(root, 'browser-profile'),
        '--ignore-certificate-errors-spki-list=' + pin,
        '--no-first-run',
        origin,
      ],
      { stdio: 'ignore', detached: true },
    );
    await once(child, 'spawn');
    child.unref();
    break;
  }
  case 'native-user':
    execFileSync(process.execPath, ['scripts/hosted-user.mjs', 'developer'], {
      stdio: 'inherit',
      env: { ...process.env, STOCKBRIDGE_DATA_DIR: nativeData },
    });
    break;
  default:
    throw new Error('Use prepare, serve (Docker backend), native, native-user, or browser.');
}
