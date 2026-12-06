import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { serverFixture, listen, close } from '../support/server-fixture.js';
import { createApp } from '../../src/server/http.js';
import { Store } from '../../src/server/store.js';
import { inspectPilotBackup, restorePilotBackup } from '../../src/server/restore.js';
import { quotationDocument } from '../../src/server/quotation-pdf.js';
import {
  blankLine,
  blankQuotation,
  emptyProfile,
  linePaise,
  type Quotation,
} from '../../src/shared/quotation.js';

test('quotation preview, issue, retrieve and restore use one company and preserve the reviewed bytes', async (t) => {
  const f = serverFixture(t);
  const app = createApp(f.service);
  const url = await listen(app);
  t.after(() => close(app));
  async function post(action: string, input: object = {}) {
    return fetch(url + '/api/quotations/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Stockbridge-Request': '1' },
      body: JSON.stringify({ companyId: 'demo-a', ...input }),
    });
  }
  async function ok(action: string, input: object = {}) {
    const r = await post(action, input);
    const res = await r.json();
    assert.equal(r.status, 200, JSON.stringify(res).slice(0, 200));
    return res;
  }
  const home = await ok('home');
  assert.ok(home.profile.name);
  const profile = { ...emptyProfile, name: 'Tyre Works', terms: 'Payment on delivery' };
  await ok('profile', { version: 0, profile });
  const draft: Quotation = await ok('new', { id: 'first' });
  assert.equal(draft.details.terms, profile.terms);
  assert.equal((await ok('new', { id: 'first' })).number, draft.number);
  assert.equal((await post('open', { companyId: 'demo-b', id: 'first' })).status, 404);
  const details = {
    ...draft.details,
    lines: [
      { ...blankLine('A touring tyre', 'pcs'), quantity: '4', price: '5000' },
      { ...blankLine('B touring tyre', 'pcs'), quantity: '4', price: '5500' },
    ],
  };
  await ok('save', { id: 'first', version: 0, details });
  assert.deepEqual(await ok('save', { id: 'first', version: 0, details }), { version: 1 });
  assert.equal(
    (
      await post('save', {
        id: 'first',
        version: 0,
        details: { ...details, party: 'Different party' },
      })
    ).status,
    409,
  );
  const standard = await ok('preview', { id: 'first', version: 1 });
  assert.match(Buffer.from(standard.pdf, 'base64').toString('ascii', 0, 8), /^%PDF-/);
  await ok('save', { id: 'first', version: 1, details: { ...details, alternatives: true } });
  assert.equal((await post('issue', { id: 'first', version: 1, key: standard.key })).status, 409);
  const alt = await ok('preview', { id: 'first', version: 2 });
  await ok('issue', { id: 'first', version: 2, key: alt.key });
  await ok('issue', { id: 'first', version: 2, key: alt.key });
  await ok('profile', { version: 1, profile: { ...profile, name: 'New Business Name' } });
  assert.equal((await ok('issued-pdf', { id: 'first' })).pdf, alt.pdf);
  assert.equal((await post('save', { id: 'first', version: 2, details })).status, 409);
  const copy = await ok('new', { id: 'second', copyFrom: 'first' });
  assert.equal(copy.number, 2);
  assert.equal(copy.details.alternatives, true);
  assert.equal(copy.issued, false);
  const backupFile = f.service.backup().path;
  const dataDirectory = join(f.folder, 'destination');
  const target = new Store(join(dataDirectory, 'demo.sqlite'), 'demo');
  target.close();
  await restorePilotBackup({
    backupFile,
    mode: 'demo',
    dataDirectory,
    expectedSha256: inspectPilotBackup(backupFile, 'demo').sha256,
    confirmReplace: true,
  });
  const restored = new Store(join(dataDirectory, 'demo.sqlite'), 'demo');
  try {
    assert.deepEqual(
      await restored.quotations.command('issued-pdf', { companyId: 'demo-a', id: 'first' }),
      { pdf: alt.pdf },
    );
    assert.deepEqual(
      await restored.quotations.command('open', { companyId: 'demo-a', id: 'second' }),
      copy,
    );
  } finally {
    restored.close();
  }
});

test('quotation template keeps inclusive amounts, hides empty party fields and totals alternatives independently', () => {
  const details = {
    ...blankQuotation(''),
    lines: [
      { description: 'Option A', unit: 'pcs', quantity: '4', price: '5000' },
      { description: 'Option B', unit: 'pcs', quantity: '4', price: '5500' },
    ],
  };
  const quote: Quotation = {
    details,
    number: 1,
    date: '2026-12-06',
    id: 'a',
    issued: false,
    version: 0,
    party: '',
  };
  const doc = () =>
    JSON.stringify(quotationDocument({ ...emptyProfile, name: 'Sample' }, quote).content);
  assert.match(doc(), /"text":"Grand total"/);
  assert.match(doc(), /"text":"₹42,000\.00"/);
  assert.doesNotMatch(doc(), /Prepared for/);
  quote.details.alternatives = true;
  assert.doesNotMatch(doc(), /Grand total|42,000/);
  assert.match(doc(), /₹20,000.00/);
  assert.match(doc(), /₹22,000.00/);
  assert.match(doc(), /Prices include tax/);
  assert.equal(linePaise({ ...blankLine(), quantity: '0.125', price: '1.00' }), 13);
});
