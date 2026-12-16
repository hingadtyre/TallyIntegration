import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { TallyClient, TallyIdentityError, validateTallyUrl } from '../adapters/tally.js';
import { connectorProtocol, registrationEnded, type ConnectorJob } from '../shared/connector.js';
import {
  FlipkartCredentialError,
  WindowsCredentialProtector,
} from '../server/flipkart-credentials.js';
import { connectorLog, probeHealth, serveHealth } from './health.js';

interface Configuration {
  origin: string;
  protectedToken: string;
  revoked?: boolean;
}
const storage = process.env.LOCALAPPDATA;
if (!storage) throw new Error('Run the connector under your Windows account.');
const directory = join(storage, 'Stockbridge Connector');
const file = join(directory, 'connection.json');
const log = connectorLog(directory);
const protector = new WindowsCredentialProtector();

function httpsOrigin(value: string) {
  const origin = new URL(value);
  if (
    origin.protocol !== 'https:' ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  )
    throw new Error('Enter the HTTPS address of your Stockbridge workspace.');
  return origin.origin;
}
class RegistrationRevoked extends Error {}

async function post(origin: string, path: string, body: unknown, token?: string) {
  const response = await fetch(httpsOrigin(origin) + '/connector/' + path, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  // A proxy can challenge a request without the workspace ever seeing it.
  if (token && response.status === 401 && result?.error === registrationEnded)
    throw new RegistrationRevoked('Computer registration ended.');
  if (!response.ok)
    throw new Error(typeof result.error === 'string' ? result.error : 'Workspace request failed.');
  return result;
}
async function read(job: ConnectorJob) {
  const endpoint = validateTallyUrl(job.endpoint);
  const allowed = process.env.STOCKBRIDGE_CONNECTOR_ALLOWED_ENDPOINT;
  if (allowed && endpoint !== validateTallyUrl(allowed))
    throw new Error('Set the workspace Tally connection address to the local test fixture.');
  const tally = new TallyClient(endpoint);
  const work = job.read;
  switch (work.kind) {
    case 'companies':
      return tally.listCompanies();
    case 'stock':
      return tally.readStock(work.company, work.asOf);
    case 'ledgers':
      return tally.listLedgers(work.company);
    case 'bills':
      return tally.readSalesBills(work.company, work.ledgerId, work.from, work.to);
    default:
      throw new Error('Unsupported connector read.');
  }
}
async function register() {
  const parts: Buffer[] = [];
  for await (const bytes of process.stdin) parts.push(bytes);
  const input = JSON.parse(
    Buffer.concat(parts)
      .toString('utf8')
      .replace(/^\uFEFF/, ''),
  );
  const origin = httpsOrigin(input.origin);
  const token = randomBytes(32).toString('hex');
  const companies = await new TallyClient(validateTallyUrl(input.endpoint)).listCompanies();
  const protectedToken = (
    await protector.protect(Buffer.from(token), Buffer.from(origin))
  ).toString('base64');
  await post(origin, 'register', {
    username: input.username,
    password: input.password,
    label: hostname(),
    companies,
    token,
    protocol: connectorProtocol,
  });
  saveConfiguration({ origin, protectedToken });
}
function saveConfiguration(config: Configuration) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
async function unlockRegistration() {
  const config: Configuration = JSON.parse(readFileSync(file, 'utf8'));
  if (config.revoked) throw new RegistrationRevoked('Computer registration ended.');
  httpsOrigin(config.origin);
  const token = (
    await protector.unprotect(
      Buffer.from(config.protectedToken, 'base64'),
      Buffer.from(config.origin),
    )
  ).toString();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid saved registration.');
  return { config, token };
}
async function run() {
  const { config, token } = await unlockRegistration();
  let status = 'Connecting to workspace';
  let readFailed = false;
  const health = await serveHealth(directory, () => status);
  log('Connector started.');
  try {
    for (;;) {
      log();
      try {
        const { job } = await post(config.origin, 'poll', { protocol: connectorProtocol }, token);
        if (status !== 'Workspace connected') {
          status = 'Workspace connected';
          log(status);
        }
        if (!job) continue;
        let result;
        try {
          result = { rows: await read(job) };
          if (readFailed) log('Tally read succeeded.');
          readFailed = false;
        } catch (e) {
          if (!readFailed) log('Tally read failed. Check Tally and the loaded companies.');
          readFailed = true;
          result = {
            error: e instanceof Error ? e.message : 'Tally read failed.',
            identity: e instanceof TallyIdentityError,
          };
        }
        await post(config.origin, 'result', { id: job.id, ...result }, token);
      } catch (error) {
        if (error instanceof RegistrationRevoked) {
          log('Registration ended. Run Install.cmd -Reconnect to register again.');
          saveConfiguration({ ...config, revoked: true });
          return;
        }
        if (status !== 'Retrying workspace connection') {
          status = 'Retrying workspace connection';
          log(status);
        }
        await delay(3000);
      }
    }
  } finally {
    health.close();
    log('Connector stopped.');
  }
}
try {
  switch (process.argv[2]) {
    case '--version':
      console.log('Stockbridge connector protocol', connectorProtocol);
      break;
    case 'register':
      await register();
      break;
    case 'verify-registration':
      await unlockRegistration();
      break;
    case 'probe': {
      const status = await probeHealth(directory);
      if (status) console.log(status);
      else process.exitCode = 1;
      break;
    }
    case 'run':
      await run();
      break;
    default:
      throw new Error('Run the connector installer.');
  }
} catch (e) {
  if (process.argv[2] === 'run') log('Connector startup or operation failed. Run Status.cmd.');
  if (e instanceof FlipkartCredentialError)
    console.error('Windows could not protect or unlock the connector registration.');
  else console.error(e instanceof Error ? e.message : 'Connector failed.');
  process.exitCode = 1;
}
