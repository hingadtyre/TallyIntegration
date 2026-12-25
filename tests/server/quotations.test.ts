import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import pdfMake from 'pdfmake';
import { serverFixture, listen, close } from '../support/server-fixture.js';
import { createApp } from '../../src/server/http.js';
import { Store } from '../../src/server/store.js';
import { inspectPilotBackup, restorePilotBackup } from '../../src/server/restore.js';
import { quotationDocument, renderQuotation } from '../../src/server/quotation-pdf.js';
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
  const backupFile = (await f.service.backup()).path;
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

test('an unissued preview expires at midnight in India and retries of an issued PDF still succeed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T18:29:59Z') });
  const { quotations } = serverFixture(t).store;
  const command = (action: string, input: object) =>
    quotations.command(action, { companyId: 'demo-a', ...input });
  await command('profile', { version: 0, profile: { ...emptyProfile, name: 'Sample' } });
  const draft = { id: 'overnight', version: 1 };
  const details = {
    ...blankQuotation(''),
    validUntil: '2026-12-01',
    lines: [{ ...blankLine('Tyre'), price: '100' }],
  };
  await command('new', { id: draft.id });
  await command('save', { ...draft, version: 0, details });
  const preview = await command('preview', draft);
  assert.ok('key' in preview);
  t.mock.timers.setTime(Date.parse('2026-12-01T18:30:00Z'));
  await assert.rejects(command('issue', { ...draft, key: preview.key }), /preview the PDF again/);
  await assert.rejects(command('preview', draft), /validity date/);
  await command('save', { ...draft, details: { ...details, validUntil: '' } });
  const current = { ...draft, version: 2 };
  const updated = await command('preview', current);
  assert.ok('key' in updated);
  const issue = () => command('issue', { ...current, key: updated.key });
  const issued = await issue();
  assert.ok('issued' in issued && issued.issued);
  assert.equal(issued.date, '2026-12-02');
  t.mock.timers.setTime(Date.parse('2026-12-02T18:30:00Z'));
  assert.deepEqual(await issue(), issued);
  assert.deepEqual(await command('issued-pdf', current), { pdf: updated.pdf });
});

// Inspect the rendered lines, since the template alone cannot tell us where pdfmake put them.
async function renderedPages(doc: ReturnType<typeof quotationDocument>) {
  const stream = await pdfMake.createPdf(doc).getStream();
  type Line = { x: number; getWidth(): number; inlines: { text: string }[] };
  const pages = (
    stream as typeof stream & {
      _pdfMakePages: { items: { type: string; item: Line }[] }[];
    }
  )._pdfMakePages;
  stream.end();
  return pages.map((page) =>
    page.items
      .filter(({ type }) => type === 'line')
      .map(({ item }) => {
        const text = item.inlines.map((inline) => inline.text).join('');
        const right = item.x + item.getWidth();
        assert.ok(item.x >= 37.99 && right <= 557.29, text);
        return { text, right };
      }),
  );
}

test('long unbroken quotation fields wrap without pushing prices beyond the A4 margins', async () => {
  const code = 'A'.repeat(48);
  const doc = quotationDocument(
    { ...emptyProfile, name: 'S'.repeat(80) },
    {
      id: 'a',
      number: 1,
      date: '2026-12-06',
      issued: false,
      version: 0,
      party: code,
      details: {
        ...blankQuotation('T'.repeat(150)),
        party: code,
        reference: 'R'.repeat(100),
        lines: [{ ...blankLine(code, 'pcs'), price: '100' }],
      },
    },
  );
  const text = (await renderedPages(doc)).flat().map((line) => line.text);
  assert.equal(text.filter((line) => line === '₹100.00').length, 3);
  assert.equal(text.filter((line) => /^A+$/.test(line)).join(''), code + code);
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

const seller = { ...emptyProfile, name: 'Tyre Works' };
const shipping = { ...blankLine('Shipping'), pricePending: true };

function offer(lines: Quotation['details']['lines'], alternatives = false, terms = ''): Quotation {
  return {
    id: 'quote',
    number: 1,
    date: '2026-12-06',
    issued: false,
    version: 0,
    party: '',
    details: { ...blankQuotation(terms), lines, alternatives },
  };
}

test('a pending charge spans both price columns and the subtotal excludes it', async () => {
  const tyre = { ...blankLine('Tyre', 'pcs'), quantity: '2', price: '123.45' };
  const doc = quotationDocument(seller, offer([tyre, shipping]));
  const template = JSON.stringify(doc.content);
  assert.match(template, /"text":"To be confirmed","colSpan":2,"alignment":"right"/);
  assert.match(template, /Subtotal excluding shipping/);
  assert.doesNotMatch(template, /Grand total|₹0\.00/);
  const [page] = await renderedPages(doc);
  const pending = page.filter((line) => line.text === 'To be confirmed');
  assert.equal(pending.length, 1);
  const heading = page.find((line) => line.text === 'Amount')!;
  assert.ok(Math.abs(pending[0].right - heading.right) < 0.01);
  assert.equal(page.filter((line) => line.text === '₹246.90').length, 2);
  assert.ok(page.some((line) => line.text === 'Prices include tax.'));
});

test('pending prices are distinct from free items on standard and alternative quotations', async () => {
  for (const alternatives of [true, false]) {
    const fitting = { ...blankLine('Fitting', 'pcs'), quantity: '4', pricePending: true };
    const pending = offer([shipping, fitting], alternatives, 'Call before delivery');
    const pdf = await renderQuotation(seller, pending);
    assert.equal(pdf.toString('ascii', 0, 5), '%PDF-');
    const text = JSON.stringify(quotationDocument(seller, pending).content);
    assert.equal(text.match(/To be confirmed/g)?.length, 2);
    assert.match(text, /4 pcs/);
    assert.match(text, /Call before delivery/);
    assert.doesNotMatch(text, /₹|Grand total|Subtotal|Prices include tax/);

    const free = { ...blankLine('Balancing'), price: '0' };
    const mixed = JSON.stringify(
      quotationDocument(seller, offer([free, shipping, fitting], alternatives)).content,
    );
    assert.match(mixed, /Prices include tax/);
    assert.equal(mixed.match(/₹0\.00/g)?.length, alternatives ? 2 : 3);
    if (alternatives) {
      assert.match(mixed, /Option price/);
      assert.doesNotMatch(mixed, /Grand total|Subtotal/);
    } else assert.match(mixed, /Subtotal of priced items/);
  }
});

test('a long pending line keeps its full text, one price notice and repeating headings across A4 pages', async () => {
  const code = 'X'.repeat(2000);
  const terms = 'Y'.repeat(2000);
  const lines = [
    ...Array.from({ length: 31 }, (_, i) => ({ ...blankLine('Tyre ' + (i + 1)), price: '100' })),
    { ...blankLine(code), pricePending: true },
  ];
  const pages = await renderedPages(quotationDocument(seller, offer(lines, false, terms)));
  assert.ok(pages.length > 1);
  for (const [index, page] of pages.entries()) {
    assert.ok(page.some((line) => line.text === 'Description'));
    assert.ok(page.some((line) => line.text === 'Page ' + (index + 1) + ' of ' + pages.length));
  }
  const text = pages.flat().map((line) => line.text);
  assert.equal(text.filter((line) => /^X+$/.test(line)).join(''), code);
  assert.equal(text.filter((line) => /^Y+$/.test(line)).join(''), terms);
  for (const label of [
    'To be confirmed',
    'Subtotal of priced items',
    '₹3,100.00',
    'Prices include tax.',
  ])
    assert.equal(text.filter((line) => line === label).length, 1, label);
});
