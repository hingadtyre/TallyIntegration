import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { fireEvent, render, screen, within } from '../../support/client-dom.js';
import DocumentPreview from '../../../src/client/screens/DocumentPreview.js';
import { csvGrid, wordText } from '../../../src/client/screens/document-preview-data.js';
import type { DocumentEntry } from '../../../src/shared/documents.js';

function file(name: string, size: number): DocumentEntry {
  return { id: 'original', kind: 'file', name, size, version: 1, parentId: null, createdAt: '' };
}

// Minimal Office packages with either compressed or stored XML parts.
function archive(xml: Record<string, string>, compressed = true) {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(xml)) {
    const bytes = Buffer.from(text);
    const data = compressed ? deflateRawSync(bytes) : bytes;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(compressed ? 8 : 0, 8);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    local.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, Buffer.from(name), data);
    directory.push(entry, Buffer.from(name));
    offset += local.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

test('Word previews plain paragraph text without rendering markup or loading linked content', async (t) => {
  const body = archive({
    'word/document.xml':
      '<w:document xmlns:w="urn:test"><w:body><w:p><w:r><w:t>Tyres &amp; tubes</w:t></w:r></w:p><w:p><w:t>&lt;img src="example"&gt;</w:t></w:p></w:body></w:document>',
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(body));
  render(<DocumentPreview file={file('Letter.DOCX', body.length)} onClose={() => {}} />);
  const preview = await screen.findByText(/Tyres & tubes/);
  assert.equal(preview.textContent, 'Tyres & tubes\n<img src="example">');
  assert.equal(preview.childElementCount, 0);
  assert.equal(fetch.mock.callCount(), 1);
  const link = screen.getByRole('link', { name: 'Download' });
  assert.equal(link.getAttribute('download'), 'Letter.DOCX');
  assert.equal(link.getAttribute('href'), '/api/documents/download?id=original');
});

test('Excel resolves sheet names and sparse columns, shows saved values and switches sheets locally', async (t) => {
  const body = archive(
    {
      'xl/workbook.xml':
        '<workbook xmlns:r="urn:test"><sheets><sheet name="Sales" r:id="sales"/><sheet name="Returns" r:id="returns"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':
        '<Relationships><Relationship Id="returns" Target="worksheets/sheet1.xml"/><Relationship Id="sales" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><r><t>Tube</t></r><r><t>less</t></r></si></sst>',
      'xl/worksheets/sheet2.xml':
        '<worksheet><sheetData><row r="4"><c r="B4" t="s"><v>0</v></c><c r="D4"><f>2+2</f><v>4</v></c></row></sheetData></worksheet>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row><c t="inlineStr"><is><t>Pending</t></is></c><c t="b"><v>1</v></c><c r="AB2"><v>20</v></c></row></sheetData></worksheet>',
    },
    false,
  );
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(body));
  render(<DocumentPreview file={file('Stock.xlsx', body.length)} onClose={() => {}} />);
  const table = within(await screen.findByRole('table'));
  assert.equal(table.getByRole('rowheader').textContent, '4');
  assert.deepEqual(
    table.getAllByRole('cell').map((cell) => cell.textContent),
    ['', 'Tubeless', '', '4'],
  );
  fireEvent.change(screen.getByRole('combobox', { name: 'Sheet' }), { target: { value: '1' } });
  await screen.findByText('Pending');
  assert.equal(screen.getByText('TRUE').tagName, 'TD');
  assert.ok(screen.getByText(/Partial preview/));
  assert.equal(fetch.mock.callCount(), 1);
});

test('Office rejects malformed archives, XML entities, oversize parts and understated inflated sizes', async () => {
  const signal = new AbortController().signal;
  const part = (text: string) => archive({ 'word/document.xml': text });
  const wrongSize = part('<document><t>Extra data</t></document>');
  wrongSize.writeUInt32LE(1, wrongSize.length - 22 - 46 - 'word/document.xml'.length + 24);
  for (const contents of [
    Buffer.from('Invalid'),
    part('<!DOCTYPE document [<!ENTITY x "untrusted">]><document><t>&x;</t></document>'),
    part('<document><t>' + 'x'.repeat(4 * 1024 * 1024) + '</t></document>'),
    wrongSize,
  ])
    await assert.rejects(wordText(new Blob([contents]), signal));
});

test('CSV handles embedded quotes, newlines, escaped fields and partial row limits as text', () => {
  const grid = csvGrid('a,"b,c","Line ""1""\nLine 2"\r\n=1+1,,\r\n', false);
  assert.deepEqual(
    grid.rows.map((row) => row.cells),
    [
      ['a', 'b,c', 'Line "1"\nLine 2'],
      ['=1+1', '', ''],
    ],
  );
  assert.equal(grid.partial, false);
  const many = csvGrid('a\tb\n'.repeat(151), false, '\t');
  assert.equal(many.rows.length, 150);
  assert.deepEqual(many.rows[0].cells, ['a', 'b']);
  assert.equal(many.partial, true);
});

test('long text requests a bounded prefix, flags the preview and preserves the original download', async (t) => {
  let range = '';
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    range = new Headers(init.headers).get('Range') ?? '';
    return new Response('First line', { status: 206 });
  });
  render(<DocumentPreview file={file('Details.txt', 500_000_000)} onClose={() => {}} />);
  await screen.findByText('First line');
  assert.ok(screen.getByText(/Partial preview/));
  assert.equal(range, 'bytes=0-262143');
  assert.equal(
    screen.getByRole('link', { name: 'Download' }).getAttribute('download'),
    'Details.txt',
  );
});

test('oversize and unsupported files download without fetching the full file for preview', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response());
  for (const item of [
    file('Letter.doc', 200),
    file('Large.pdf', 500_000_000),
    file('Photo.svg', 17),
  ]) {
    const view = render(<DocumentPreview file={item} onClose={() => {}} />);
    await screen.findByText(/Download the original/);
    assert.equal(
      screen.getByRole('link', { name: 'Download' }).getAttribute('download'),
      item.name,
    );
    assert.equal(view.container.querySelectorAll('iframe, img').length, 0);
    view.unmount();
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('raster previews require a matching signature and preserve download on decoding errors', async (t) => {
  let body = Buffer.from('<svg/>');
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  const invalid = render(
    <DocumentPreview file={file('Photo.png', body.length)} onClose={() => {}} />,
  );
  await screen.findByText(/Preview unavailable/);
  assert.equal(screen.queryAllByRole('img').length, 0);
  invalid.unmount();
  body = Buffer.from('\x89PNG\r\n\x1a\n', 'latin1');
  render(<DocumentPreview file={file('Photo.png', body.length)} onClose={() => {}} />);
  const img = await screen.findByRole('img', { name: 'Photo.png' });
  assert.match(img.getAttribute('src')!, /^blob:/);
  fireEvent.error(img);
  assert.ok(screen.getByText(/Preview unavailable/));
  assert.equal(
    screen.getByRole('link', { name: 'Download' }).getAttribute('download'),
    'Photo.png',
  );
});

test('only a checked PDF uses an iframe and closing releases its object URL', async (t) => {
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  let body = '<b>fake</b>';
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  const invalid = render(
    <DocumentPreview file={file('Copy.pdf', body.length)} onClose={() => {}} />,
  );
  await screen.findByText(/Preview unavailable/);
  assert.equal(invalid.container.querySelectorAll('iframe').length, 0);
  invalid.unmount();
  body = '%PDF-1.7';
  const valid = render(<DocumentPreview file={file('Copy.pdf', body.length)} onClose={() => {}} />);
  const frame = await screen.findByTitle('PDF preview');
  const url = frame.getAttribute('src')!;
  assert.match(url, /^blob:/);
  valid.unmount();
  assert.deepEqual(revoked.mock.calls[0].arguments, [url]);
});
