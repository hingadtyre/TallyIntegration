import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectorLog } from '../../src/connector/health.js';

test('connector rotates seven local calendar days without touching other files', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'connector-logs-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const logs = join(folder, 'logs');
  mkdirSync(logs);
  writeFileSync(join(logs, 'customer.log'), 'other');
  const log = connectorLog(folder);
  for (let day = 25; day <= 32; day++) log('Connector started.', new Date(2026, 11, day, 12));
  const names = readdirSync(logs).sort();
  assert.equal(names.length, 8);
  assert.equal(names[0], 'connector-2026-12-26.log');
  assert.equal(names[7], 'customer.log');
  assert.match(
    readFileSync(join(logs, 'connector-2027-01-01.log'), 'utf8'),
    /2027-01-01 12:00:00 Connector started/,
  );
  log(undefined, new Date(2027, 0, 8));
  assert.deepEqual(readdirSync(logs), ['customer.log']);
});

test('unavailable diagnostic storage does not interrupt the connector', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'connector-logs-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, 'logs'), 'unrelated file');
  assert.doesNotThrow(() => connectorLog(folder)('Connector started.'));
});
