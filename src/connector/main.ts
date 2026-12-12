import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { TallyClient, TallyIdentityError, validateTallyUrl } from '../adapters/tally.js';
import { connectorProtocol, type ConnectorJob } from '../shared/connector.js';
import { WindowsCredentialProtector } from '../server/flipkart-credentials.js';

interface Configuration {
  origin: string;
  protectedToken: string;
}
const storage = process.env.LOCALAPPDATA;
if (!storage) throw new Error('Run the connector under your Windows account.');
const file = join(storage, 'Stockbridge Connector', 'connection.json');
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
  if (token && response.status === 401)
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
  const temporary = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify({ origin, protectedToken }), { flag: 'wx', mode: 0o600 });
  renameSync(temporary, file);
}
async function run() {
  const config: Configuration = JSON.parse(readFileSync(file, 'utf8'));
  const token = (
    await protector.unprotect(
      Buffer.from(config.protectedToken, 'base64'),
      Buffer.from(config.origin),
    )
  ).toString();
  for (;;) {
    try {
      const { job } = await post(config.origin, 'poll', { protocol: connectorProtocol }, token);
      if (!job) continue;
      let result;
      try {
        result = { rows: await read(job) };
      } catch (e) {
        result = {
          error: e instanceof Error ? e.message : 'Tally read failed.',
          identity: e instanceof TallyIdentityError,
        };
      }
      await post(config.origin, 'result', { id: job.id, ...result }, token);
    } catch (error) {
      if (error instanceof RegistrationRevoked) return;
      await delay(3000);
    }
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
    case 'run':
      await run();
      break;
    default:
      throw new Error('Run the connector installer.');
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : 'Connector failed.');
  process.exitCode = 1;
}
