import assert from 'node:assert/strict';
import test from 'node:test';
import { fireEvent, render, response, screen, waitFor, within } from '../../support/client-dom.js';
import DocumentsScreen from '../../../src/client/screens/DocumentsScreen.js';
import { ViewerContext } from '../../../src/client/viewer.js';
import {
  DOCUMENT_CHUNK_SIZE,
  DOCUMENT_LIMIT,
  type DocumentEntry,
} from '../../../src/shared/documents.js';

const folder: DocumentEntry = {
  id: 'accounts',
  parentId: null,
  kind: 'folder',
  name: 'Accounts',
  createdAt: '2026-11-05T12:23:00Z',
  version: 1,
  size: 0,
};
const child = { ...folder, parentId: folder.id, id: 'year', name: '2026' };
const file: DocumentEntry = {
  ...folder,
  kind: 'file',
  id: 'bill',
  name: 'Invoice.txt',
  size: 12,
  version: 4,
};
function library(entries: DocumentEntry[]) {
  return response({
    entries,
    limit: DOCUMENT_LIMIT,
    used: entries.reduce((sum, item) => sum + item.size, 0),
  });
}

const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => fireEvent.click(button(name));
const closed = () => waitFor(() => assert.equal(screen.queryAllByRole('dialog').length, 0));
const list = '/api/documents/library';

test('Viewers can add to shared folders and browse files without management actions', async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    urls.push(path);
    if (path === list)
      return library([folder, child, { ...file, createdBy: 'priya', parentId: child.id }]);
    return new Response('Four tyres');
  });
  render(
    <ViewerContext.Provider value>
      <DocumentsScreen />
    </ViewerContext.Provider>,
  );
  const search = await screen.findByRole('searchbox');
  assert.ok(screen.getByText('12 B of 500 MB used'));
  assert.equal(screen.queryByText(file.name), null);
  fireEvent.change(search, { target: { value: 'inVOIce' } });
  assert.ok(screen.getByText('1 result across all folders'));
  click('All documents / Accounts / 2026');
  assert.equal((search as HTMLInputElement).value, '');
  assert.ok(button('Accounts'));
  assert.ok(button('2026'));
  assert.equal(screen.queryByRole('button', { name: /^(Rename|Move|Delete|More actions)/ }), null);
  assert.ok(button('Upload files'));
  assert.ok(screen.getByLabelText('Choose files'));
  assert.ok(screen.getByText('priya'));
  click('Large icons');
  assert.ok(screen.getByText('priya'));
  click('Details');
  const link = screen.getByRole('link', { name: 'Download Invoice.txt' });
  assert.equal(link.getAttribute('download'), file.name);
  assert.equal(link.getAttribute('href'), '/api/documents/download?id=bill');
  click('View Invoice.txt');
  await screen.findByText('Four tyres');
  click('Close');
  click('Accounts');
  assert.ok(button('Open 2026'));
  assert.ok(screen.getByText('Not recorded'));
  click('New folder');
  assert.ok(screen.getByLabelText('Folder name'));
  click('Cancel');
  assert.deepEqual(urls, [list, '/api/documents/download?id=bill']);
});

test('a Viewer creates a subfolder and sees the creator after refresh', async (t) => {
  const entries = [folder];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === list) return library(entries);
    assert.equal(path, '/api/documents/folder');
    assert.deepEqual(JSON.parse(String(init.body)), { name: child.name, parentId: folder.id });
    entries.push({ ...child, createdBy: 'ravi' });
    return response({ id: child.id });
  });
  render(
    <ViewerContext.Provider value>
      <DocumentsScreen />
    </ViewerContext.Provider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Open Accounts' }));
  click('New folder');
  fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: child.name } });
  click('Create folder');
  await screen.findByText('ravi');
  assert.ok(button('Open 2026'));
  assert.equal(screen.queryByRole('button', { name: /^(Rename|Move|Delete|More actions)/ }), null);
});

test('More identifies the full name and opens the same owner actions without changing a file on dismissal', async (t) => {
  const long = {
    ...file,
    name: 'Tyre specifications and warranty terms for the current financial year.pdf',
  };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    calls.push(path);
    return library([long, folder]);
  });
  render(<DocumentsScreen />);
  await screen.findByRole('button', { name: 'View ' + long.name });
  click('Large icons');
  assert.equal(button('View ' + long.name).title, long.name);
  for (const label of ['Rename', 'Move', 'Delete']) {
    click('More actions for ' + long.name);
    const dialog = screen.getByRole('dialog', { name: long.name });
    assert.equal(
      within(dialog).getAllByRole('button', { name: /^(Rename|Move|Delete)$/ }).length,
      3,
    );
    fireEvent.click(within(dialog).getByRole('button', { name: label }));
    assert.ok(screen.getByRole('dialog', { name: new RegExp('^' + label) }));
    click('Cancel');
    await closed();
  }
  click('More actions for Accounts');
  click('Close dialog');
  await closed();
  assert.ok(screen.getByRole('link', { name: 'Download ' + long.name }));
  assert.deepEqual(calls, [list]);
  click('Details');
});

test('Viewers sort the whole document library and keep column choices across layouts and visits', async (t) => {
  window.localStorage.clear();
  t.after(() => window.localStorage.clear());
  const files = Array.from({ length: 62 }, (_, i) => ({
    ...file,
    id: 'doc-' + i,
    name: 'Bill ' + (i + 1) + '.txt',
    size: i + 1,
    createdBy: i === 61 ? 'anita' : i === 60 ? 'zoya' : null,
  }));
  const calls = t.mock.method(globalThis, 'fetch', async () => library([...files, folder]));
  const show = () =>
    render(
      <ViewerContext.Provider value>
        <DocumentsScreen />
      </ViewerContext.Provider>,
    );
  const first = show();
  const rows = () =>
    Array.from(
      screen.getByRole('list', { name: 'Files and folders' }).querySelectorAll('.docs-filename'),
      (el) => el.textContent,
    );
  const picker = () => within(screen.getByLabelText('Document columns'));
  const sort = () => screen.getByLabelText<HTMLSelectElement>('Sort by');
  await screen.findByText('Bill 1.txt');
  assert.equal(rows().length, 60);
  assert.equal(sort().selectedOptions[0].textContent, 'Newest');
  fireEvent.click(screen.getByLabelText(/^Created by\. Sort ascending/));
  assert.deepEqual(rows().slice(0, 4), ['Accounts', 'Bill 62.txt', 'Bill 61.txt', 'Bill 1.txt']);
  fireEvent.click(screen.getByLabelText(/^Created by, sorted ascending/));
  assert.deepEqual(rows().slice(0, 4), ['Accounts', 'Bill 61.txt', 'Bill 62.txt', 'Bill 1.txt']);
  fireEvent.click(picker().getByLabelText('Date added'));
  click('Large icons');
  assert.equal(sort().selectedOptions[0].textContent, 'Created by Z–A');
  assert.equal(screen.queryByText('5 Nov 2026'), null);
  assert.equal(calls.mock.callCount(), 1);
  first.unmount();
  show();
  await screen.findByText('Bill 61.txt');
  assert.equal(sort().selectedOptions[0].textContent, 'Created by Z–A');
  assert.equal(picker().getByLabelText<HTMLInputElement>('Date added').checked, false);
  fireEvent.click(picker().getByLabelText('Created by'));
  assert.equal(sort().selectedOptions[0].textContent, 'Name A–Z');
  assert.equal(screen.queryByText('anita'), null);
  assert.equal(sort().options.length, 6);
  fireEvent.change(sort(), { target: { value: 'size' } });
  assert.deepEqual(rows().slice(0, 3), ['Accounts', 'Bill 62.txt', 'Bill 61.txt']);
  for (const label of ['Size', 'Type']) fireEvent.click(picker().getByLabelText(label));
  assert.equal(sort().options.length, 2);
  assert.ok(screen.getByLabelText('Download Bill 1.txt'));
  click('Details');
  fireEvent.click(picker().getByText('Reset'));
  assert.equal(sort().options.length, 10);
  assert.equal(sort().selectedOptions[0].textContent, 'Newest');
  assert.equal(calls.mock.callCount(), 2);
});

test('layout choice persists, folders precede files, sorting and search work across both layouts', async (t) => {
  window.localStorage.clear();
  t.after(() => window.localStorage.clear());
  const recent = {
    ...file,
    name: 'Notes.pdf',
    id: 'notes',
    size: 1250000,
    createdAt: '2026-12-20T04:00:00Z',
  };
  t.mock.method(globalThis, 'fetch', async () => library([file, recent, folder]));
  const first = render(<DocumentsScreen />);
  const entries = await screen.findByRole('list', { name: 'Files and folders' });
  const order = () =>
    within(entries)
      .getAllByRole('button', { name: /^(View|Open) / })
      .map((item) => item.getAttribute('aria-label'));
  assert.deepEqual(order(), ['Open Accounts', 'View Notes.pdf', 'View Invoice.txt']);
  assert.ok(screen.getByText('1.25 MB'));
  assert.ok(screen.getByText('20 Dec 2026'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '.' } });
  assert.ok(screen.getByText('2 results across all folders'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
  click('Large icons');
  fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'name' } });
  assert.deepEqual(order(), ['Open Accounts', 'View Invoice.txt', 'View Notes.pdf']);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } });
  click('Clear search');
  first.unmount();
  render(<DocumentsScreen />);
  assert.equal(
    (await screen.findByRole('button', { name: 'Large icons' })).getAttribute('aria-pressed'),
    'true',
  );
  click('Details');
  assert.equal(button('Details').getAttribute('aria-pressed'), 'true');
});

test('owners create folders and move files with version checks. A folder cannot move into its own subtree', async (t) => {
  const writes: unknown[] = [];
  let entries = [folder, child, file];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === list) return library(entries);
    writes.push([path, JSON.parse(String(init.body))]);
    if (path.endsWith('/folder')) entries.push({ ...child, id: 'new', name: 'Purchases' });
    if (path.endsWith('/move'))
      entries = entries.map((item) => (item.id === file.id ? { ...item, parentId: 'new' } : item));
    return response({ ok: true });
  });
  render(<DocumentsScreen />);
  fireEvent.click(await screen.findByRole('button', { name: 'Open Accounts' }));
  click('New folder');
  fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: '  Purchases  ' } });
  click('Create folder');
  await screen.findByText('Purchases');
  click('All documents');
  click('Move Accounts');
  const dialog = within(screen.getByRole('dialog'));
  assert.deepEqual(
    dialog.getAllByRole('option').map((option) => option.textContent),
    ['All documents'],
  );
  assert.ok((button('Move here') as HTMLButtonElement).disabled);
  click('Cancel');
  click('Delete Accounts');
  assert.ok(screen.getByText(/Only empty folders can be deleted/));
  assert.equal(screen.queryByRole('button', { name: 'Delete permanently' }), null);
  click('Cancel');
  click('Move Invoice.txt');
  fireEvent.change(screen.getByLabelText('Destination folder'), { target: { value: 'new' } });
  click('Move here');
  await closed();
  await waitFor(() => assert.equal(screen.queryAllByText('Invoice.txt').length, 0));
  click('Open Accounts');
  click('Open Purchases');
  assert.ok(button('View Invoice.txt'));
  assert.deepEqual(writes, [
    ['/api/documents/folder', { parentId: folder.id, name: 'Purchases' }],
    ['/api/documents/move', { id: file.id, parentId: 'new', version: file.version }],
  ]);
});

test('rename preserves the file extension, failed operations stay visible and delete needs confirmation', async (t) => {
  const writes: unknown[] = [];
  let entries = [file];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === list) return library(entries);
    const input = JSON.parse(String(init.body));
    writes.push([path, input]);
    if (writes.length === 1) return response({ error: 'Name already in use.' }, 409);
    entries = path.endsWith('/rename') ? [{ ...file, name: input.name, version: 5 }] : [];
    return response({ ok: true });
  });
  render(<DocumentsScreen />);
  fireEvent.click(await screen.findByRole('button', { name: 'Rename Invoice.txt' }));
  const name = screen.getByRole('textbox', { name: 'File name' });
  assert.equal((name as HTMLInputElement).value, 'Invoice');
  fireEvent.change(name, { target: { value: 'Existing' } });
  click('Rename');
  await screen.findByText('Name already in use.');
  fireEvent.change(name, { target: { value: 'Receipt' } });
  click('Rename');
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Receipt.txt' }));
  click('Cancel');
  assert.equal(writes.length, 2);
  click('Delete Receipt.txt');
  click('Delete permanently');
  await screen.findByText('No documents yet');
  assert.deepEqual(writes.slice(1), [
    ['/api/documents/rename', { id: file.id, version: 4, name: 'Receipt.txt' }],
    ['/api/documents/delete', { id: file.id, version: 5 }],
  ]);
});

test('a Viewer uploads multiple files in chunks to the open folder and the receipt reports both renames and failures', async (t) => {
  const starts: unknown[] = [];
  const offsets: string[] = [];
  const size = DOCUMENT_CHUNK_SIZE + 8;
  const saved = { ...file, parentId: folder.id, name: 'Invoice (2).txt', size };
  const entries = [folder];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === list) return library(entries);
    if (path.endsWith('/start')) {
      starts.push(JSON.parse(String(init.body)));
      if (starts.length === 2) return response({ error: 'Storage full.' }, 413);
      return response({ id: 'new' });
    }
    if (path.includes('/chunk?')) {
      offsets.push(path);
      return response({ ok: true });
    }
    assert.equal(path, '/api/documents/finish');
    entries.push(saved);
    return response(saved);
  });
  render(
    <ViewerContext.Provider value>
      <DocumentsScreen />
    </ViewerContext.Provider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Open Accounts' }));
  const files = [new File([new Uint8Array(size)], file.name), new File(['test'], 'extra.pdf')];
  fireEvent.change(screen.getByLabelText('Choose files'), { target: { files } });
  const receipt = within(await screen.findByRole('alert'));
  assert.ok(receipt.getByText('1 of 2 uploaded'));
  assert.ok(receipt.getByText('Invoice.txt saved as Invoice (2).txt'));
  assert.ok(receipt.getByText(/extra.pdf.*Storage full/));
  assert.deepEqual(starts, [
    { name: file.name, parentId: folder.id, size },
    { name: 'extra.pdf', parentId: folder.id, size: 4 },
  ]);
  assert.deepEqual(offsets, [
    '/api/documents/chunk?id=new&offset=0',
    '/api/documents/chunk?id=new&offset=' + DOCUMENT_CHUNK_SIZE,
  ]);
  click('Dismiss upload results');
  await screen.findByRole('button', { name: 'View Invoice (2).txt' });
});

test('failed library load retries and cancelling a drop stops the batch and releases the current upload', async (t) => {
  const actions: string[] = [];
  let retry = false;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === list) {
      if (retry) return library([]);
      retry = true;
      return response({ error: 'Unavailable' }, 503);
    }
    actions.push(path);
    if (path.endsWith('/start')) return response({ id: 'pending' });
    if (path.includes('/chunk?'))
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('Cancelled')));
      });
    return response({ ok: true });
  });
  render(
    <ViewerContext.Provider value>
      <DocumentsScreen />
    </ViewerContext.Provider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  fireEvent.drop(await screen.findByText('No documents yet'), {
    dataTransfer: { files: [new File(['1'], 'A.txt'), new File(['2'], 'B.txt')] },
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel remaining uploads' }));
  await screen.findByText('0 of 2 uploaded');
  assert.deepEqual(actions, [
    '/api/documents/start',
    '/api/documents/chunk?id=pending&offset=0',
    '/api/documents/cancel',
  ]);
});
