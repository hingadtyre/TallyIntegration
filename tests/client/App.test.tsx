import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  render,
  screen,
  within,
  fireEvent,
  waitFor,
  response,
  pendingResponse,
  act,
} from '../support/client-dom.js';
import type {
  FlipkartConnectionStatus,
  MappingInput,
  Review,
  Snapshot,
} from '../../src/shared/contracts.js';
import type {
  MarketplaceAccount,
  MarketplaceListingView,
} from '../../src/shared/marketplace-contracts.js';
import { initialState } from '../../src/server/seed.js';
import { createApp } from '../../src/server/http.js';
import { InventoryService } from '../../src/server/service.js';
import { MarketplaceService } from '../../src/server/marketplace-service.js';
import { close, listen, serverFixture } from '../support/server-fixture.js';
import type { ShopDashboard } from '../../src/shared/odoo.js';
import { App } from '../../src/client/App.js';
import { formatDateTime } from '../../src/client/format.js';
import { startTrackingMessage } from '../../src/shared/stock-coverage.js';

function findPublicationResults() {
  // Publish checks every selected pickup and reloads Inventory before opening the results.
  return screen.findByRole('dialog', { name: 'Stock publication results' }, { timeout: 5_000 });
}

const disconnectedFlipkart: FlipkartConnectionStatus = {
  state: 'not-configured',
  checkedAt: null,
  expiresAt: null,
  applicationIdHint: null,
  message: 'No Flipkart API credentials are saved.',
};

test('Inventory labels the three source checks and identifies the selected seller and marketplace', async (t) => {
  const state = initialState('demo', 'unused');
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);

  await screen.findByRole('button', { name: 'Refresh inventory' });
  const title = screen.getByRole('heading', { name: 'Inventory', level: 1 });
  const heading = within(title.closest('header')!);
  const refresh = heading.getByRole('button', { name: 'Refresh inventory' });
  const times = heading.getByRole('group', { name: 'Inventory check times' });
  assert.ok(title.compareDocumentPosition(times) & window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(times.compareDocumentPosition(refresh) & window.Node.DOCUMENT_POSITION_FOLLOWING);
  const terms = within(times).getAllByRole('term');
  assert.equal(terms.length, 3);
  assert.equal(terms[0].textContent, 'Tally stock');
  assert.ok(within(terms[1]).getByText(state.accounts[0].name));
  assert.equal(terms[2].textContent, 'Stock reservations');
  assert.equal(within(times).getAllByRole('definition').length, terms.length);
  const logo = within(terms[1]).getByRole('img', { name: 'Flipkart' });
  assert.ok(logo.closest('[title="Flipkart"]'));
});

test('Inventory pages whole items while keeping edits, filters and bulk selections across pages', async (t) => {
  const state = initialState('demo', 'unused');
  const base = state.items.find((item) => item.id === 'item-a')!;
  const mapping = state.listings.find((row) => row.itemId === base.id)!;
  state.items = Array.from({ length: 51 }, (_, i) => ({
    ...base,
    name: 'Tyre ' + String(i + 1).padStart(2, '0'),
    id: 'tyre-' + i,
  }));
  state.listings = state.items.map((item) => ({
    ...mapping,
    id: 'listing-' + item.id,
    itemId: item.id,
    sku: 'SKU-' + item.name,
  }));
  state.proposals = [];
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);
  const selectAll = await screen.findByLabelText('Select all filtered listings');
  assert.equal(document.querySelectorAll('.parent-row').length, 50);
  assert.equal(screen.queryByText('Tyre 51'), null);
  fireEvent.click(selectAll);
  assert.ok(screen.getByText(/51 selected listings across all pages/));
  const page = screen.getByLabelText('Stock item page');
  fireEvent.change(page, { target: { value: '1' } });
  assert.equal(screen.getByLabelText<HTMLInputElement>('Select SKU-Tyre 51').checked, true);
  const label = 'Keep back from marketplaces for Tyre 51';
  fireEvent.change(screen.getByLabelText(label), { target: { value: '4' } });
  fireEvent.change(page, { target: { value: '0' } });
  assert.equal(screen.queryByText(/hidden by filters/), null);
  fireEvent.click(screen.getByRole('button', { name: 'Show unsaved edits' }));
  assert.equal(screen.getByLabelText<HTMLInputElement>(label).value, '4');
  assert.equal(document.activeElement, screen.getByLabelText(label));
  const search = screen.getByLabelText('Search stock items and listings');
  fireEvent.change(search, { target: { value: 'Tyre 01' } });
  assert.ok(screen.getByText(/50 hidden by filters/));
  fireEvent.change(search, { target: { value: '' } });
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Stock item page').value, '0');
  fireEvent.click(screen.getByRole('button', { name: 'Show unsaved edits' }));
  assert.equal(screen.getByLabelText<HTMLInputElement>(label).value, '4');
});

test('Inventory orders mapped listings by the displayed Set of, then SKU and pickup location', async (t) => {
  const state = initialState('demo', 'unused');
  const base = state.listings.find((listing) => listing.itemId === 'item-a')!;
  const pair = {
    ...base,
    sku: 'PAIR-A',
    packSize: 2,
    packSource: 'packages' as const,
    packageCount: 2,
  };
  state.listings = [
    { ...base, id: 'unknown', sku: 'UNKNOWN', location: 'East', packSize: null, verified: false },
    {
      ...base,
      id: 'ten',
      sku: 'TEN',
      location: 'East',
      packSize: 10,
      packSource: 'manual',
      packageCount: 1,
    },
    {
      ...pair,
      id: 'pair-b',
      sku: 'PAIR-B',
      location: 'East',
      packageCount: 1,
      packageAvailable: true,
      verified: false,
    },
    { ...pair, id: 'pair-west', location: 'West' },
    { ...pair, id: 'pair-east', location: 'East' },
  ];
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);

  const buttons = await screen.findAllByRole('button', { name: /^Edit Set of for / });
  assert.deepEqual(
    buttons.map((button) => button.getAttribute('aria-label')),
    [
      'Edit Set of for PAIR-A at East',
      'Edit Set of for PAIR-A at West',
      'Edit Set of for PAIR-B at East',
      'Edit Set of for TEN at East',
      'Edit Set of for UNKNOWN at East',
    ],
  );
});

for (const scenario of [
  { entry: 'row', companySync: true, keepPaused: false },
  { entry: 'toolbar', companySync: false, keepPaused: false },
  { entry: 'edit', companySync: true, keepPaused: true },
]) {
  test(`Inventory confirms stock use for a billing-only listing from its ${scenario.entry} in one save`, async (t) => {
    const state = initialState('demo', 'unused');
    const listing = state.listings[0];
    const item = state.items.find((row) => row.id === listing.itemId)!;
    const company = state.companies.find((row) => row.id === item.companyId)!;
    company.automation = scenario.companySync;
    company.stockTrackingFrom =
      scenario.entry === 'toolbar' ? undefined : '2026-11-24T18:30:00.000Z';
    Object.assign(listing, {
      sourceScope: null,
      paused: true,
      packSize: 2,
      packSource: 'manual',
      skuMappingId: 'billing-listing',
      packConfirmedAt: '2026-12-02T08:00:00Z',
    });
    const saves: MappingInput[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/state') return response(state);
      assert.equal(url, '/api/mappings');
      const input: MappingInput = JSON.parse(String(init?.body));
      saves.push(input);
      listing.sourceScope = 'company';
      listing.paused = input.keepPaused === true;
      return response(state);
    });
    render(<App />);
    const select = await screen.findByRole('checkbox', { name: 'Select ' + listing.sku });
    const row = within(select.closest('tr')!);
    assert.ok(row.getByText('Billing only'));
    if (scenario.entry === 'edit') {
      fireEvent.click(row.getByRole('button', { name: /Edit Set of/ }));
      assert.ok(screen.queryByRole('button', { name: 'Save Set of' }));
      fireEvent.click(screen.getByLabelText('Use company stock to supply this pickup location'));
    } else if (scenario.entry === 'toolbar') {
      fireEvent.click(select);
      const toolbar = screen
        .getAllByRole('button', { name: 'Set up stock sync' })
        .find((button) => !button.closest('tr'))!;
      fireEvent.click(toolbar);
    } else fireEvent.click(row.getByRole('button', { name: 'Set up stock sync' }));
    const dialog = within(screen.getByRole('dialog'));
    const participation = dialog.getByRole('radio', {
      name: scenario.companySync
        ? 'Join company stock sync after checks pass'
        : 'Join company stock sync when it is turned on',
    });
    assert.ok((participation as HTMLInputElement).checked);
    assert.ok(
      dialog.getByText(
        company.stockTrackingFrom
          ? /keeps the tracking date of 25 Nov 2026.*2 Tally units/
          : /Once starting stock is confirmed.*2 Tally units/,
      ),
    );
    if (scenario.keepPaused)
      fireEvent.click(dialog.getByRole('radio', { name: 'Keep this listing paused' }));
    if (scenario.entry === 'edit') {
      fireEvent.change(dialog.getByLabelText('Tally units per sale'), { target: { value: '3' } });
      assert.ok(dialog.getByText(/checks earlier bills against the new Set of/));
    }
    const save = dialog.getByRole<HTMLButtonElement>('button', { name: 'Save and recheck stock' });
    assert.ok(save.disabled);
    fireEvent.click(
      dialog.getByLabelText(
        /This stock source and Set of apply to eligible orders from the tracking date/,
      ),
    );
    fireEvent.click(save);
    await waitFor(() =>
      assert.ok(!screen.queryByRole('dialog'), 'The stock setup should close after one save.'),
    );
    assert.equal(saves.length, 1);
    assert.equal(saves[0].listingId, listing.id);
    assert.equal(saves[0].sourceScope, 'company');
    assert.equal(saves[0].packSize, scenario.entry === 'edit' ? 3 : 2);
    assert.equal(saves[0].keepPaused, scenario.keepPaused);
    assert.equal(saves[0].confirmPackEvidence, true);
    assert.equal(saves[0].confirmTrackedOrderPack, true);
    assert.equal(saves[0].expectedStockTrackingFrom, company.stockTrackingFrom ?? null);
  });
}

for (const mode of ['live', 'demo'] as const) {
  test(`Inventory shows a product link only for a live listing with a supplied URL (${mode})`, async (t) => {
    const state = initialState('demo', 'unused');
    state.mode = mode;
    const listing = state.listings.find((row) => row.itemId === 'item-a')!;
    listing.productUrl = 'https://www.flipkart.com/sample-tyre/p/itm123?pid=FSN123';
    t.mock.method(globalThis, 'fetch', async () => response(state));
    render(<App />);

    const select = (await screen.findByRole('checkbox', {
      name: `Select ${listing.sku}`,
    })) as HTMLInputElement;
    const links = screen.queryAllByRole('link', { name: /on Flipkart \(opens in a new tab\)/ });
    if (mode === 'demo') {
      assert.equal(links.length, 0);
      return;
    }
    assert.equal(links.length, 1);
    const link = within(select.closest('tr')!).getByRole('link', {
      name: `View ${listing.sku} on Flipkart (opens in a new tab)`,
    });
    assert.equal(link.getAttribute('href'), listing.productUrl);
    assert.equal(link.getAttribute('target'), '_blank');
    assert.ok(link.getAttribute('rel')?.includes('noopener'));
    link.focus();
    assert.equal(document.activeElement, link);
    fireEvent.click(link);
    assert.equal(select.checked, false);
    assert.equal(screen.queryByRole('dialog'), null);
  });
}

test('Inventory explains which source times and seller units a fallback calculation used', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items[0];
  const seller = state.accounts[0];
  const outlet = { ...seller, id: 'outlet', name: 'Outlet' };
  state.accounts.push(outlet);
  const savedAt = '2026-12-03T07:36:00.000Z';
  const calculatedAt = '2026-12-03T11:07:00.000Z';
  item.physical = 14;
  item.observedAt = calculatedAt;
  item.keepBackUnits = 0;
  state.inventoryReservations = {
    [item.companyId]: {
      issues: {},
      items: {
        [item.id]: {
          checkedAt: savedAt,
          calculatedAt,
          physical: 14,
          itemVersion: item.version,
          unit: item.unit,
          keepBackUnits: 0,
          units: 6,
          bySeller: [
            { accountId: seller.id, units: 2 },
            { accountId: outlet.id, units: 4 },
          ],
          sources: {
            tallyAt: calculatedAt,
            sellers: [
              { accountId: seller.id, checkedAt: calculatedAt },
              { accountId: outlet.id, checkedAt: savedAt, issue: 'Order check unavailable.' },
            ],
          },
        },
      },
    },
  };
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);
  const button = await screen.findByRole('button', { name: '6 reserved' });
  const row = within(button.closest('tr')!);
  assert.ok(row.getByText('Available using saved inputs'));
  assert.ok(row.getByText('8 ' + item.unit));
  fireEvent.click(button);
  const popup = within(screen.getByRole('region', { name: 'Reserved for orders' }));
  const savedSeller = within(popup.getByText('Outlet').closest('li')!);
  assert.ok(savedSeller.getByText('Orders checked through ' + formatDateTime(savedAt)));
  assert.ok(savedSeller.getByText('4'));
  assert.ok(savedSeller.getByText('Order check unavailable.'));
  assert.ok(popup.getByText('Tally stock observed ' + formatDateTime(calculatedAt)));
});

test('Inventory remembers No marketplace even with a single seller', async (t) => {
  const state = initialState('demo', 'unused');
  state.preferenceScope = 'no-marketplace-test';
  state.companies[0].automation = true;
  state.accounts = [state.accounts[0]];
  t.mock.method(globalThis, 'fetch', async () => response(state));
  const first = render(<App />);
  const picker = () => screen.getByLabelText<HTMLInputElement>('Seller account');
  await screen.findByLabelText('Seller account');
  assert.equal(picker().value, state.accounts[0].name);
  fireEvent.click(picker());
  fireEvent.click(screen.getByRole('option', { name: 'No marketplace' }));
  assert.equal(picker().value, 'No marketplace');
  assert.equal(screen.queryByText('Review saved proposals before publishing.'), null);
  assert.equal(screen.queryByRole('button', { name: /Unmapped listings/ }), null);
  assert.ok(screen.getByText('No seller selected'));
  assert.equal(screen.queryByLabelText('Select all filtered listings'), null);
  assert.equal(screen.queryByText('No mapped listing'), null);
  assert.ok(screen.getByLabelText('Search Tally items'));
  assert.equal(screen.queryByText('All Flipkart sellers'), null);
  assert.equal(screen.queryByRole('button', { name: 'Map listing' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Turn off automatic updates' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Calculate' }), null);
  assert.ok(screen.getByText('Tally stock items'));
  first.unmount();
  render(<App />);
  await screen.findByLabelText('Seller account');
  assert.equal(picker().value, 'No marketplace');
  fireEvent.click(picker());
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart ' + state.accounts[0].name }));
  assert.equal(picker().value, state.accounts[0].name);
});

test('the seller filter changes listing identities while preserving the shared item reservation breakdown', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items[0];
  item.physical = 10;
  item.keepBackUnits = 2;
  const first = state.accounts[0];
  first.name = 'Main Store';
  const other = { ...first, id: 'other-seller', name: 'Outlet Store' };
  state.accounts.push(other);
  const listing = state.listings.find((row) => row.itemId === item.id)!;
  state.listings.push({ ...listing, id: 'other-listing', accountId: other.id });
  const company = state.companies[0];
  const checkedAt = '2026-03-10T10:00:00.000Z';
  company.stockTrackingFrom = checkedAt;
  company.reservationCheckOnOpen = 'first-startup';
  const balances = {
    [item.id]: {
      physical: item.physical,
      itemVersion: item.version,
      units: 4,
      checkedAt,
      unit: item.unit,
      keepBackUnits: item.keepBackUnits,
      bySeller: [
        { accountId: first.id, units: 3 },
        { accountId: other.id, units: 1 },
      ],
    },
  };
  const requests: unknown[] = [];
  state.inventoryReservations = {
    [company.id]: { items: balances, issues: {}, attemptedAt: checkedAt },
  };
  const check = pendingResponse();
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/inventory/reservations/open') {
      requests.push(JSON.parse(String(init?.body)));
      return check.promise;
    }
    assert.equal(url, '/api/state');
    return response(state);
  });
  render(<App />);
  await screen.findByRole('button', { name: '4 reserved' });
  for (const seller of [first, other]) {
    const picker = screen.getByRole<HTMLInputElement>('combobox', { name: 'Seller account' });
    fireEvent.click(picker);
    const menu = within(screen.getByRole('listbox', { name: 'Seller account' }));
    for (const account of [first, other]) {
      const option = menu.getByRole('option', { name: 'Flipkart ' + account.name });
      assert.ok(within(option).getByRole('img', { name: 'Flipkart' }));
    }
    if (seller === first)
      fireEvent.click(menu.getByRole('option', { name: 'Flipkart Main Store' }));
    else {
      fireEvent.keyDown(picker, { key: 'ArrowDown' });
      fireEvent.keyDown(picker, { key: 'Enter' });
    }
    const selected = screen.getByRole<HTMLInputElement>('combobox', { name: 'Seller account' });
    assert.equal(selected.value, seller.name);
    assert.equal(document.activeElement, selected);
    assert.ok(within(selected.parentElement!).getByRole('img', { name: 'Flipkart' }));
    assert.equal(screen.queryByRole('listbox', { name: 'Seller account' }), null);
    fireEvent.change(screen.getByLabelText('Search stock items and listings'), {
      target: { value: item.name },
    });
    const listingRow = screen
      .getByRole('checkbox', { name: 'Select ' + listing.sku })
      .closest('tr')!;
    assert.ok(within(listingRow).getByText(seller.name));
    assert.ok(within(listingRow).getByRole('img', { name: 'Flipkart' }));
    assert.ok(screen.getByText('4 ' + item.unit));
    const trigger = screen.getByRole('button', { name: '4 reserved' });
    fireEvent.click(trigger);
    const popup = screen.getByRole('region', { name: 'Reserved for orders' });
    assert.deepEqual(
      within(popup)
        .getAllByRole('listitem')
        .map((row) => row.textContent?.trim()),
      ['Flipkart · Main Store3', 'Flipkart · Outlet Store1'],
    );
    fireEvent.keyDown(trigger, { key: 'Escape' });
    assert.equal(screen.queryByRole('region', { name: 'Reserved for orders' }), null);
  }
  assert.deepEqual(requests, [{ companyId: item.companyId }]);
  fireEvent.click(screen.getByRole('button', { name: 'Activity' }));
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  assert.ok(screen.getByRole('button', { name: '4 reserved' }));
  assert.ok(screen.getByText('Checking reservations…'));
  assert.ok(screen.getByText('Orders checked through ' + formatDateTime(checkedAt)));
  const next = '2026-03-10T11:00:00.000Z';
  balances[item.id].checkedAt = next;
  state.inventoryReservations[company.id].attemptedAt = next;
  delete company.reservationCheckOnOpen;
  await act(async () => check.resolve(response({ ok: true })));
  assert.ok(screen.getByText('Orders checked through ' + formatDateTime(next)));
  assert.equal(screen.queryByText('Checking reservations…'), null);
  assert.ok(screen.getByRole('button', { name: '4 reserved' }));
  assert.deepEqual(requests, [{ companyId: item.companyId }]);
});

test('a failed first check shows its reason and Calculate replaces it for the verified item before Review', async (t) => {
  const state = initialState('demo', 'unused');
  const company = state.companies[0];
  const item = state.items[0];
  const listing = state.listings.find((row) => row.itemId === item.id)!;
  const failedAt = '2026-03-10T10:00:00.000Z';
  const checkedAt = '2026-03-10T10:04:00.000Z';
  const reason = 'Could not read orders for Main Store.';
  company.stockTrackingFrom = failedAt;
  company.reservationCheckOnOpen = 'first-startup';
  item.physical = 6;
  const firstCheck = pendingResponse();
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    paths.push(url);
    if (url === '/api/inventory/reservations/open') return firstCheck.promise;
    if (url === '/api/calculate') {
      const history = state.inventoryReservations![company.id];
      history.items[item.id] = {
        physical: 6,
        units: 4,
        unit: item.unit,
        keepBackUnits: 0,
        itemVersion: item.version,
        checkedAt,
        bySeller: [{ accountId: listing.accountId, units: 4 }],
      };
      state.proposals.push({
        listingId: listing.id,
        quantity: 0,
        calculated: 0,
        createdAt: checkedAt,
        itemVersion: item.version,
        listingVersion: listing.version,
        ruleVersion: 'test',
        edited: false,
        stale: false,
      });
      return response({ ...state, calculation: [{ listingId: listing.id, status: 'ready' }] });
    }
    assert.equal(url, '/api/state');
    return response(state);
  });
  render(<App />);
  const row = within((await screen.findByText(item.name)).closest('tr')!);
  assert.ok(row.getByText('Checking reservations…'));
  assert.equal(row.queryByRole('button', { name: /reserved/ }), null);
  state.inventoryReservations = {
    [company.id]: { items: {}, issues: {}, error: reason, attemptedAt: failedAt },
  };
  delete company.reservationCheckOnOpen;
  await act(async () => firstCheck.resolve(response({ ok: true })));
  assert.ok(row.getByText('Last reservation check failed. ' + reason));
  assert.equal(row.queryByText(/Orders checked through/), null);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select ' + listing.sku }));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Calculate' })));
  assert.equal(row.queryByText(/Last reservation check failed/), null);
  assert.ok(row.getByRole('button', { name: '4 reserved' }));
  assert.ok(row.getByText('2 tyres'));
  assert.ok(row.getByText('Orders checked through ' + formatDateTime(checkedAt)));
  assert.equal(
    screen.getByLabelText<HTMLInputElement>('Proposed stock for ' + listing.sku).value,
    '0',
  );
  assert.ok(screen.getAllByText('Last reservation check failed. ' + reason).length > 0);
  assert.deepEqual(paths, [
    '/api/state',
    '/api/inventory/reservations/open',
    '/api/state',
    '/api/calculate',
  ]);
});

test('a server restart starts a replacement opening check even when the tracking date and browser are unchanged', async (t) => {
  const state = initialState('demo', 'unused');
  const company = state.companies[0];
  const item = state.items[0];
  state.items = [item];
  company.stockTrackingFrom = '2026-03-10T00:00:00.000Z';
  company.reservationCheckOnOpen = 'first-process';
  t.mock.timers.enable({ apis: ['setInterval'] });
  const first = pendingResponse();
  const second = pendingResponse();
  const checks = [first, second];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/inventory/reservations/open') return checks.shift()!.promise;
    assert.equal(url, '/api/state');
    return response(state);
  });
  render(<App />);
  await act(async () => {});
  assert.equal(checks.length, 1);
  company.reservationCheckOnOpen = 'second-process';
  await act(async () => t.mock.timers.tick(15_000));
  assert.equal(checks.length, 0);
  delete company.reservationCheckOnOpen;
  state.inventoryReservations = {
    [company.id]: {
      items: {
        [item.id]: {
          physical: item.physical!,
          unit: item.unit,
          keepBackUnits: 0,
          units: 0,
          bySeller: [],
          itemVersion: item.version,
          checkedAt: new Date().toISOString(),
        },
      },
      issues: {},
    },
  };
  await act(async () => second.resolve(response({ ok: true })));
  await act(async () => first.resolve(response({ error: 'The old connection closed.' }, 503)));
  assert.ok(screen.getByRole('button', { name: '0 reserved' }));
  assert.equal(screen.queryByText(/old connection closed/), null);
  assert.equal(screen.queryByText('Checking reservations…'), null);
});

test('dashboard polling shows verified zeroes, retains the original stock and unit on failure, and isolates companies', async (t) => {
  const state = initialState('demo', 'unused');
  const company = state.companies[0];
  const item = state.items[0];
  const checkedAt = '2026-03-10T10:00:00.000Z';
  company.stockTrackingFrom = checkedAt;
  state.settings.marketplaceSeconds = 86_400;
  state.items = [item, ...state.items.filter((row) => row.companyId !== company.id)];
  item.physical = 10;
  item.keepBackUnits = 2;
  const balance = {
    physical: 10,
    units: 0,
    itemVersion: item.version,
    checkedAt,
    bySeller: [],
    unit: item.unit,
    keepBackUnits: 2,
  };
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse(checkedAt) });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    return response(state);
  });
  render(<App />);
  await act(async () => {});
  assert.ok(screen.getByText('Reservation check needed'));
  const history = { items: { [item.id]: balance }, issues: {} as Record<string, string> };
  state.inventoryReservations = { [company.id]: history };
  await act(async () => t.mock.timers.tick(150_000));
  assert.ok(screen.getByRole('button', { name: '0 reserved' }));
  assert.ok(screen.getByText('8 tyres'));
  await act(async () => t.mock.timers.tick(150_000));
  assert.ok(screen.getByRole('button', { name: '0 reserved' }));
  item.keepBackUnits = 1;
  item.physical = 5;
  item.unit = 'boxes';
  item.version++;
  history.issues[item.id] = 'The seller connection needs attention.';
  await act(async () => t.mock.timers.tick(15_000));
  assert.ok(screen.getByText('Available at last check'));
  assert.ok(screen.getByText('Current availability unverified'));
  assert.ok(screen.getByText('8 tyres'));
  assert.ok(screen.getByText('5 boxes'));
  assert.ok(screen.getByText('Orders checked through ' + formatDateTime(checkedAt)));
  assert.ok(screen.getByText(/Last reservation check failed.*seller connection/));
  fireEvent.click(screen.getByRole('button', { name: '0 reserved (last verified)' }));
  assert.ok(screen.getByText(/10 tyres in Tally, 2 kept back/));
  fireEvent.change(screen.getByLabelText('Tally company'), {
    target: { value: state.companies[1].id },
  });
  assert.equal(screen.queryByRole('button', { name: '0 reserved' }), null);
  assert.equal(screen.queryByRole('region', { name: 'Reserved for orders' }), null);
  assert.equal(screen.queryByText(/seller connection needs attention/), null);
  assert.ok(requests.every((url) => url === '/api/state'));
});

for (const scenario of [
  {
    name: 'a known previous unit',
    previousUnit: 'cartons',
    message: 'You previously kept back 2 cartons.',
    quantity: 2,
  },
  {
    name: 'an unknown original unit',
    previousUnit: '',
    message: 'Your saved quantity is 2. Its original unit is unknown.',
    quantity: 0,
  },
]) {
  test(`Inventory confirms the keep-back for ${scenario.name} in the current unit`, async (t) => {
    const state = initialState('demo', 'unused');
    const item = state.items[0];
    item.name = 'Packing tape';
    item.unit = 'rolls';
    item.keepBackPreviousUnit = scenario.previousUnit;
    item.keepBackUnits = 2;
    let saved: Record<string, unknown> | undefined;
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/state') return response(state);
      if (url === '/api/items/keep-back/preview')
        return response({ physical: item.physical, reservedUnits: 0, itemVersion: item.version });
      assert.equal(url, '/api/items/keep-back');
      saved = JSON.parse(String(init?.body));
      return response({
        ...state,
        items: state.items.map((row) =>
          row.id === item.id
            ? {
                ...row,
                keepBackUnits: scenario.quantity,
                keepBackPreviousUnit: undefined,
                version: row.version + 1,
              }
            : row,
        ),
      });
    });
    render(<App />);
    const name = 'Keep back from marketplaces for Packing tape';
    const description = `${scenario.message} Enter the quantity to keep back in rolls.`;
    const input = await screen.findByRole<HTMLInputElement>('spinbutton', { name, description });
    assert.equal(input.value, '');
    assert.equal(saved, undefined);
    fireEvent.change(input, { target: { value: String(scenario.quantity) } });
    fireEvent.click(within(input.closest('form')!).getByRole('button', { name: 'Save' }));
    await waitFor(() => assert.ok(!screen.queryByText(description)));
    assert.equal(
      screen.getByRole<HTMLInputElement>('spinbutton', { name }).value,
      String(scenario.quantity),
    );
    assert.deepEqual(saved, {
      companyId: item.companyId,
      itemId: item.id,
      itemVersion: item.version,
      keepBackUnits: scenario.quantity,
    });
  });
}

test('an open keep-back draft rechecks changed reservations and outages without repeating identical polls', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items.find((row) => row.id === 'item-a')!;
  const company = state.companies.find((row) => row.id === item.companyId)!;
  const checkedAt = '2026-12-01T10:00:00.000Z';
  company.automation = true;
  company.stockTrackingFrom = checkedAt;
  item.keepBackUnits = 2;
  item.physical = 10;
  const balance = {
    physical: 10,
    itemVersion: item.version,
    checkedAt,
    keepBackUnits: 2,
    units: 0,
    unit: item.unit,
    bySeller: [],
  };
  state.inventoryReservations = { [company.id]: { items: { [item.id]: balance }, issues: {} } };
  const fresh = { physical: 10, reservedUnits: 0, itemVersion: item.version };
  const slow = pendingResponse();
  const latest = pendingResponse();
  let checks = 0;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const poll = () => act(async () => t.mock.timers.tick(15_000));
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/state') return response(state);
    assert.equal(url, '/api/items/keep-back/preview');
    checks++;
    if (checks === 1) return response(fresh);
    return checks === 2 ? slow.promise : latest.promise;
  });
  render(<App />);
  const field = await screen.findByLabelText<HTMLInputElement>(
    `Keep back from marketplaces for ${item.name}`,
  );
  const form = within(field.closest('form')!);
  fireEvent.change(field, { target: { value: '0' } });
  await form.findByText('Available for marketplaces');
  await poll();
  assert.equal(checks, 1);
  balance.units = 3;
  await poll();
  assert.equal(checks, 2);
  assert.equal(form.queryByText('Available for marketplaces'), null);
  assert.ok(form.getByText('Checking unbilled orders…'));
  assert.ok(form.getByText(/Keeping back fewer units can increase/));
  company.stockIssue = 'read-failed';
  await poll();
  assert.equal(checks, 3);
  fireEvent.change(field, { target: { value: '1' } });
  await act(async () =>
    latest.resolve(
      response({ ...fresh, reservedUnits: 3, savedInputs: true, oldestSavedAt: checkedAt }),
    ),
  );
  await act(async () => slow.resolve(response(fresh)));
  await poll();
  assert.equal(checks, 3);
  assert.equal(field.value, '1');
  assert.ok(form.getByText('Available using saved inputs'));
  assert.ok(form.getByText('6 ' + item.unit));
  assert.ok(form.getByText('Oldest saved input · ' + formatDateTime(checkedAt)));
  assert.ok(form.getByText(/Keeping back fewer units can increase/));
});

test('edits keep-back on a collapsed Tally item, previews order reservations, and saves only on request', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items.find((row) => row.id === 'item-a')!;
  item.physical = 13;
  const pair = state.listings.find((row) => row.itemId === item.id && row.packSize === 2)!;
  state.listings
    .filter((row) => row.itemId === item.id)
    .forEach((row) => {
      row.tyreFloor = row === pair;
      row.tyreAdvertise100 = row === pair;
    });
  const writes: unknown[] = [];
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state') return response(state);
    if (url === '/api/items/keep-back/preview') {
      checks++;
      if (checks > 1) return response({ error: 'Order matching unavailable' }, 409);
      return response({ physical: 13, reservedUnits: 1, itemVersion: item.version });
    }
    assert.equal(url, '/api/items/keep-back');
    const input = JSON.parse(String(init?.body));
    writes.push(input);
    return response({
      ...state,
      items: state.items.map((row) =>
        row.id === item.id
          ? { ...row, keepBackUnits: input.keepBackUnits, version: row.version + 1 }
          : row,
      ),
    });
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: `Collapse ${item.name}` }));
  const field = screen.getByRole('spinbutton', {
    name: `Keep back from marketplaces for ${item.name}`,
  }) as HTMLInputElement;
  const form = within(field.closest('form')!);
  assert.equal(field.value, '0');
  assert.equal(checks, 0);
  fireEvent.change(field, { target: { value: '2' } });
  await form.findByText('Available for marketplaces');
  assert.ok(form.getByText('10 tyres'));
  assert.ok(form.getByText(/Set of 2 can supply 5 complete sets\..*would advertise 100/));
  fireEvent.change(field, { target: { value: '7' } });
  assert.ok(form.getByText('5 tyres'));
  assert.ok(form.getByText('6 tyres'));
  assert.ok(form.getByText(/Set of 2 can supply 2 complete sets\..*would advertise 5/));
  fireEvent.change(field, { target: { value: '9' } });
  assert.ok(form.getByText('3 tyres'));
  assert.equal(checks, 1);
  assert.deepEqual(writes, []);
  fireEvent.change(screen.getByLabelText('Search stock items and listings'), {
    target: { value: 'missing item' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Show unsaved edits' }));
  assert.equal(document.activeElement, field);
  assert.equal(field.value, '9');
  fireEvent.click(form.getByRole('button', { name: 'Save' }));
  await waitFor(() => assert.ok(!form.queryByRole('button', { name: 'Save' })));
  assert.deepEqual(writes, [
    { companyId: item.companyId, itemId: item.id, itemVersion: item.version, keepBackUnits: 9 },
  ]);
  fireEvent.change(field, { target: { value: '14' } });
  await form.findByText(/Order reservations need a fresh check/);
  assert.ok(form.getByText('0 tyres'));
  assert.ok(!form.queryByText('Available for marketplaces'));
  assert.ok(!(form.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled);
  fireEvent.change(field, { target: { value: '-1' } });
  assert.ok((form.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled);
  fireEvent.keyDown(field, { key: 'Escape' });
  assert.equal(field.value, '9');
  assert.equal(writes.length, 1);
});

test('startup shows progress until the inventory snapshot arrives', async (t) => {
  let finish!: (response: Response) => void;
  t.mock.method(
    globalThis,
    'fetch',
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  render(<App />);
  assert.ok(screen.getByText('Opening your inventory workspace…'));
  assert.equal(screen.queryByRole('heading', { name: 'Inventory' }), null);

  finish(response(initialState('demo', 'unused')));
  await screen.findByRole('heading', { name: 'Inventory' });
  assert.equal(screen.queryByText('Opening your inventory workspace…'), null);
});

test('startup failure exposes the server error and a retry action', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    response({ error: 'Workspace could not be opened.' }, 503),
  );
  render(<App />);

  await screen.findByText('Workspace could not be opened.');
  assert.ok(screen.getByRole('button', { name: 'Try again' }));
  assert.equal(screen.queryByRole('heading', { name: 'Inventory' }), null);
});

test('listing actions dismiss on an outside click, another row, and Escape', async (t) => {
  const state = initialState('demo', 'unused');
  t.mock.method(globalThis, 'fetch', async () => response(state));
  await act(async () => {
    render(<App />);
  });
  const first = screen.getByLabelText('Actions for SAMPLE-CEAT-1-1');
  const second = screen.getByLabelText('Actions for SAMPLE-CEAT-2-2');
  const firstMenu = first.closest('details')!;
  const secondMenu = second.closest('details')!;
  const select = screen.getByRole('checkbox', {
    name: 'Select SAMPLE-CEAT-1-1',
  }) as HTMLInputElement;
  const click = (element: HTMLElement) => {
    fireEvent.pointerDown(element);
    fireEvent.click(element);
  };

  click(first);
  assert.ok(firstMenu.open);
  click(select);
  assert.ok(select.checked);
  assert.ok(!firstMenu.open);

  click(first);
  click(second);
  assert.ok(!firstMenu.open);
  assert.ok(secondMenu.open);
  const history = within(secondMenu).getByRole('button', { name: 'View history' });
  history.focus();
  fireEvent.keyDown(history, { key: 'Escape' });
  assert.ok(!secondMenu.open);
  assert.ok(document.activeElement === second);
});

test('collapsing and expanding navigation preserves filters, the selected screen and unsaved inputs', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.method, undefined);
    assert.equal(String(input), '/api/state');
    return response(initialState('demo', 'unused'));
  });
  render(<App />);
  await screen.findByRole('heading', { name: 'Inventory' });
  const expand = screen.getByRole('button', { name: 'Expand sidebar' });
  assert.equal(expand.getAttribute('aria-expanded'), 'false');
  assert.equal(expand.textContent?.trim(), '');
  fireEvent.click(expand);
  const search = screen.getByRole('textbox', { name: 'Search stock items and listings' });
  fireEvent.change(search, { target: { value: 'Apollo' } });

  const collapse = screen.getByRole('button', { name: 'Collapse sidebar' });
  assert.equal(collapse.getAttribute('aria-expanded'), 'true');
  fireEvent.click(collapse);
  assert.equal(
    screen.getByRole('button', { name: 'Expand sidebar' }).getAttribute('aria-expanded'),
    'false',
  );
  assert.equal((search as HTMLInputElement).value, 'Apollo');

  const navigation = within(screen.getByRole('navigation', { name: 'Main navigation' }));
  fireEvent.click(navigation.getByRole('button', { name: 'Settings' }));
  assert.equal(
    navigation.getByRole('button', { name: 'Settings' }).getAttribute('aria-current'),
    'page',
  );
  const address = screen.getByRole('textbox', { name: /Connection address/ });
  fireEvent.change(address, { target: { value: 'http://127.0.0.1:9001/' } });
  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
  assert.ok(screen.getByRole('heading', { name: 'Settings', level: 1 }));
  assert.equal((address as HTMLInputElement).value, 'http://127.0.0.1:9001/');
  assert.equal(
    screen.getByRole('button', { name: 'Collapse sidebar' }).getAttribute('aria-expanded'),
    'true',
  );

  fireEvent.click(navigation.getByRole('button', { name: 'Inventory' }));
  assert.equal(
    (screen.getByRole('textbox', { name: 'Search stock items and listings' }) as HTMLInputElement)
      .value,
    'Apollo',
  );
});

test('reloading a workspace keeps its screen, company and seller for this history entry', async (t) => {
  const state = initialState('demo', 'unused');
  state.needsComputer = true;
  const seller = { ...state.accounts[0], id: 'other', name: 'Other seller' };
  state.accounts.push(seller);
  t.mock.method(globalThis, 'fetch', async () => response(state));
  const first = render(<App />);
  await screen.findByRole('heading', { name: 'Connections', level: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  fireEvent.change(screen.getByLabelText('Tally company'), { target: { value: 'demo-b' } });
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart Other seller' }));
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  first.unmount();

  render(<App />);
  await screen.findByRole('heading', { name: 'Settings', level: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Tally company').value, 'demo-b');
  assert.equal(screen.getByLabelText<HTMLInputElement>('Seller account').value, seller.name);
});

test('narrow navigation closes after selection and resizing preserves the sidebar state', async (t) => {
  const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')!;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 800 });
  t.after(() => Object.defineProperty(window, 'innerWidth', originalWidth));
  t.mock.method(globalThis, 'fetch', async () => response(initialState('live', 'unused')));
  render(<App />);
  await screen.findByRole('heading', { name: 'Inventory' });

  const toggle = screen.getByRole('button', { name: 'Expand sidebar' });
  const settings = screen.getByRole('button', { name: 'Settings' });
  const company = screen.getByLabelText('Tally company');
  fireEvent.click(toggle);
  act(() => settings.focus());
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  fireEvent.keyDown(settings, { key: 'Escape' });
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, toggle);
  fireEvent.click(toggle);
  act(() => settings.focus());
  act(() => company.focus());
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, company);

  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
  assert.equal(
    screen.getByRole('button', { name: 'Collapse sidebar' }).getAttribute('aria-expanded'),
    'true',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  assert.ok(screen.getByRole('heading', { name: 'Settings', level: 1 }));
  assert.equal(
    screen.getByRole('button', { name: 'Expand sidebar' }).getAttribute('aria-expanded'),
    'false',
  );

  act(() => {
    Object.defineProperty(window, 'innerWidth', { value: 1200 });
    window.dispatchEvent(new window.Event('resize'));
  });
  assert.equal(
    screen.getByRole('button', { name: 'Expand sidebar' }).getAttribute('aria-expanded'),
    'false',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }));
  act(() => settings.focus());
  act(() => company.focus());
  act(() => {
    Object.defineProperty(window, 'innerWidth', { value: 1400 });
    window.dispatchEvent(new window.Event('resize'));
  });
  assert.equal(
    screen.getByRole('button', { name: 'Collapse sidebar' }).getAttribute('aria-expanded'),
    'true',
  );
});

test('order setup keeps edits after a cancelled page, company or seller switch', async (t) => {
  const state = initialState('demo', 'unused');
  state.accounts[0].name = 'Sample seller · Flipkart';
  state.accounts.push({ ...state.accounts[0], id: 'second', name: 'Second seller' });
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    switch (String(input)) {
      case '/api/state':
        return response(state);
      case '/api/billing/workspace':
        return response({ rule: null, report: null, trackingFrom: null });
      case '/api/billing/ledgers':
        return response({ ledgers: [{ externalId: 'sales', name: 'Sales ledger' }] });
      default:
        throw new Error('Unexpected request ' + String(input));
    }
  });
  let discard = false;
  const confirm = t.mock.method(window, 'confirm', () => discard);
  render(<App />);
  await screen.findByRole('heading', { name: 'Inventory' });
  fireEvent.click(screen.getByRole('button', { name: 'Order matching' }));
  const field = await screen.findByLabelText(
    'Where do you enter the order reference on the Tally bill?',
  );
  fireEvent.change(field, { target: { value: 'manual' } });
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  const seller = screen.getByRole<HTMLInputElement>('combobox', { name: 'Seller account' });
  assert.ok(within(seller.parentElement!).getByRole('img', { name: 'Flipkart' }));
  assert.equal(seller.value, state.accounts[0].name);
  fireEvent.click(seller);
  const options = within(screen.getByRole('listbox', { name: 'Seller account' }));
  for (const account of state.accounts) {
    const option = options.getByRole('option', { name: 'Flipkart ' + account.name });
    assert.ok(within(option).getByRole('img', { name: 'Flipkart' }));
  }
  fireEvent.change(seller, { target: { value: 'second' } });
  assert.equal(options.getAllByRole('option').length, 1);
  fireEvent.keyDown(seller, { key: 'Enter' });
  const company = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Tally company' });
  fireEvent.change(company, { target: { value: state.companies[1].id } });
  assert.equal(confirm.mock.callCount(), 3);
  assert.equal(company.value, state.companies[0].id);
  assert.equal(seller.value, state.accounts[0].name);
  assert.equal((field as HTMLSelectElement).value, 'manual');
  discard = true;
  fireEvent.click(seller);
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart Second seller' }));
  const secondField = await screen.findByLabelText(
    'Where do you enter the order reference on the Tally bill?',
  );
  assert.equal(seller.value, 'Second seller');
  assert.ok(within(seller.parentElement!).getByRole('img', { name: 'Flipkart' }));
  fireEvent.change(secondField, { target: { value: 'manual' } });
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  assert.equal(confirm.mock.callCount(), 5);
  assert.ok(screen.getByRole('heading', { name: 'Settings', level: 1 }));
});

test('an empty live workspace puts Tally setup first and hides unavailable stock actions', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) === '/api/flipkart/connection') return response(disconnectedFlipkart);
    assert.equal(String(input), '/api/state');
    return response(initialState('live', 'unused'));
  });
  render(<App />);
  await screen.findByRole('heading', { name: 'Start with your Tally company' });
  const times = within(screen.getByRole('group', { name: 'Inventory check times' }));
  assert.ok(times.getByText('Marketplace listings'));
  assert.match(times.getAllByRole('definition')[1].textContent!, /^No seller selected\.?$/);
  assert.equal(times.queryByRole('img', { name: 'Flipkart' }), null);
  fireEvent.click(screen.getByRole('combobox', { name: 'Seller account' }));
  assert.ok(screen.getByRole('option', { name: 'Add account' }));
  assert.equal(screen.queryByRole('group', { name: 'Inventory views' }), null);
  for (const name of ['Calculate', /Set to zero/, /Review changes/])
    assert.equal(screen.queryByRole('button', { name }), null);

  fireEvent.click(screen.getByRole('button', { name: 'View connections' }));
  assert.ok(screen.getByRole('heading', { name: 'Connections', level: 1 }));
  assert.ok(screen.getByRole('button', { name: 'Check & discover companies' }));
  assert.ok(screen.getByRole('button', { name: 'Open Marketplaces' }));
  document.documentElement.scrollTop = 565;
  fireEvent.click(screen.getByRole('button', { name: 'Open Tally settings' }));
  assert.equal(document.documentElement.scrollTop, 0);
  assert.ok(screen.getByRole('heading', { name: 'Settings', level: 1 }));
  assert.ok(screen.getByRole('textbox', { name: /Connection address/ }));
});

test('Marketplaces opens without a Tally company and hides the company selector', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) === '/api/marketplaces') return response({ accounts: [] });
    assert.equal(String(input), '/api/state');
    return response(initialState('live', 'unused'));
  });
  render(<App />);
  await screen.findByRole('heading', { name: 'Start with your Tally company' });
  fireEvent.click(screen.getByRole('button', { name: 'Marketplaces' }));
  await screen.findByRole('heading', { name: 'Add your first marketplace account' });
  assert.equal(screen.queryByLabelText('Tally company'), null);
  assert.ok(screen.getByText('Marketplace accounts and listings'));
  fireEvent.click(screen.getByRole('button', { name: /^Inventory/ }));
  assert.ok(screen.getByLabelText('Tally company'));
});

test('a company with no stock items retains seller selection and the option to stop company sync', async (t) => {
  const state = initialState('demo', 'unused');
  state.items = [];
  state.listings = [];
  state.companies[0].automation = true;
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);
  const setup = await screen.findByRole('region', { name: 'Inventory setup' });
  assert.ok(within(setup).getByRole('heading', { name: 'No stock items imported yet' }));
  const seller = screen.getByRole('combobox', { name: 'Seller account' });
  assert.ok(seller.compareDocumentPosition(setup) & window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(screen.getByRole('button', { name: 'Turn off automatic updates' }));
});

test('Tally discovery errors stay on Connections when the seller opens Marketplaces before or after a failed check', async (t) => {
  const state = initialState('live', 'unused');
  let discoveries = 0;
  let failDiscovery!: (response: Response) => void;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/state') return response(state);
    if (url === '/api/marketplaces') return response({ accounts: [] });
    if (url === '/api/refresh')
      return new Promise<Response>((resolve) => {
        discoveries++;
        failDiscovery = resolve;
      });
    throw new Error('Unexpected route');
  });
  render(<App />);
  const connections = await screen.findByRole('button', { name: 'Connections' });
  const marketplaces = screen.getByRole('button', { name: 'Marketplaces' });
  const failure = 'Tally discovery failed.';
  fireEvent.click(connections);
  const discover = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Check & discover companies',
  });
  discover.focus();
  fireEvent.click(discover);
  assert.equal(screen.getByRole('button', { name: 'Checking Tally…' }), discover);
  assert.ok(discover.querySelector('svg.spin'));
  assert.equal(discover.getAttribute('aria-disabled'), 'true');
  assert.equal(document.activeElement, discover);
  fireEvent.click(discover);
  assert.equal(discoveries, 1);
  await act(async () => failDiscovery(response({ error: failure }, 503)));
  assert.equal(screen.getByRole('button', { name: 'Check & discover companies' }), discover);
  assert.equal(discover.disabled, false);
  assert.notEqual(discover.getAttribute('aria-disabled'), 'true');
  assert.equal(discover.querySelector('.spin'), null);
  assert.equal(screen.getByRole('alert').textContent, failure);
  fireEvent.click(connections);
  assert.equal(screen.getByRole('alert').textContent, failure);
  fireEvent.click(marketplaces);
  await screen.findByRole('heading', { name: 'Marketplaces' });
  assert.equal(screen.queryByRole('alert'), null);

  fireEvent.click(connections);
  fireEvent.click(screen.getByRole('button', { name: 'Check & discover companies' }));
  assert.equal(discoveries, 2);
  fireEvent.click(marketplaces);
  await act(async () => failDiscovery(response({ error: failure }, 503)));
  assert.equal(screen.queryByRole('alert'), null);
});

test('only the initiating Inventory toolbar shows calculation progress through failure, retry and a company switch', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const state = initialState('demo', 'unused');
  const poll = pendingResponse();
  const first = pendingResponse();
  const retry = pendingResponse();
  const calculations = [first, retry];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/state') return ++reads === 1 ? response(state) : poll.promise;
    assert.equal(url, '/api/calculate');
    return calculations.shift()!.promise;
  });
  render(<App />);
  await act(async () => {});
  await act(async () => t.mock.timers.tick(15_000));
  assert.equal(reads, 2);
  const calculate = screen.getByRole<HTMLButtonElement>('button', { name: 'Calculate' });
  assert.equal(calculate.querySelector('.spin'), null);
  await act(async () => poll.resolve(response(state)));

  calculate.focus();
  fireEvent.click(calculate);
  assert.equal(screen.getByRole('button', { name: 'Calculating…' }), calculate);
  assert.ok(calculate.querySelector('svg.spin'));
  assert.equal(calculate.getAttribute('aria-disabled'), 'true');
  assert.equal(document.activeElement, calculate);
  fireEvent.click(calculate);
  assert.equal(calculations.length, 1);
  await act(async () => first.resolve(response({ error: 'Tally did not respond.' }, 503)));
  assert.equal(screen.getByRole('alert').textContent, 'Tally did not respond.');
  assert.equal(screen.getByRole('button', { name: 'Calculate' }), calculate);
  assert.equal(calculate.querySelector('.spin'), null);
  assert.equal(calculate.disabled, false);
  assert.notEqual(calculate.getAttribute('aria-disabled'), 'true');

  fireEvent.click(calculate);
  assert.ok(screen.getByRole('button', { name: 'Calculating…' }));
  assert.equal(calculations.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'Connections' }));
  const discover = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Check & discover companies',
  });
  assert.equal(discover.disabled, true);
  assert.equal(discover.querySelector('.spin'), null);
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  fireEvent.change(screen.getByLabelText('Tally company'), { target: { value: 'demo-b' } });
  const otherCompany = screen.getByRole<HTMLButtonElement>('button', { name: 'Calculate' });
  assert.equal(otherCompany.disabled, true);
  assert.equal(otherCompany.querySelector('.spin'), null);
  await act(async () => retry.resolve(response({ ...state, calculation: [] })));
  assert.equal(otherCompany.disabled, false);
});

test('opening Inventory from a marketplace stock policy focuses the right seller, company and pickup', async (t) => {
  t.after(() => window.localStorage.removeItem('stockbridge.inventory.listingsExpanded'));
  const state = initialState('demo', 'unused');
  const second = { ...state.accounts[0], id: 'seller-b', name: 'Second seller' };
  state.accounts.push(second);
  const branch = state.companies[1];
  const base = state.listings.find((row) => row.itemId === 'item-e')!;
  const destination = {
    ...base,
    id: 'at-north',
    accountId: second.id,
    location: 'North',
    policy: 'limited' as const,
    remaining: 1,
  };
  state.listings.push(destination, { ...destination, id: 'at-south', location: 'South' });
  const marketplace: MarketplaceListingView = {
    id: 'catalogue-b',
    accountId: second.id,
    sellerId: second.id,
    sku: base.sku,
    title: 'Shared tyre',
    productId: 'shared-product',
    status: 'ACTIVE',
    imageUrl: null,
    mrp: 100,
    sellingPrice: 90,
    observedAt: new Date().toISOString(),
    version: 1,
    locations: [{ id: 'North', status: 'ENABLED', quantity: 1 }],
    stockPolicies: [
      {
        companyId: branch.id,
        companyName: branch.name,
        listingId: destination.id,
        locationId: 'North',
        paused: true,
        policy: 'limited',
        remaining: 1,
      },
    ],
  };
  let currentMapping = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const path = String(input);
    if (path === '/api/state')
      return response(
        currentMapping
          ? state
          : {
              ...state,
              listings: state.listings.map((row) =>
                row.id === destination.id ? { ...row, location: 'Changed pickup' } : row,
              ),
            },
      );
    if (path === '/api/marketplaces')
      return response({
        accounts: [
          {
            ...second,
            sellerId: second.id,
            lastRefreshedAt: marketplace.observedAt,
            connection: disconnectedFlipkart,
          },
        ],
      });
    if (path.startsWith('/api/marketplaces/listings?'))
      return response({
        listings: [marketplace],
        total: 1,
        page: 1,
        pageSize: 20,
        changes: [],
        lastRefreshedAt: marketplace.observedAt,
        catalogOwnershipVerified: true,
      });
    throw new Error('Unexpected request: ' + path);
  });
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart ' + state.accounts[0].name }));
  fireEvent.click(await screen.findByRole('button', { name: 'Collapse all' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Marketplaces' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open listings' }));
  fireEvent.click(
    await screen.findByRole('button', { name: 'Edit stock for ' + base.sku + ' at North' }),
  );
  const editor = screen.getByRole('dialog', { name: 'Edit stock' });
  fireEvent.change(within(editor).getByLabelText('Stock'), { target: { value: '2' } });
  fireEvent.click(within(editor).getByRole('button', { name: 'Change stock policy' }));
  const openInventory = within(editor).getByRole('button', { name: 'Open Inventory' });
  fireEvent.click(openInventory);
  await within(editor).findByText(/This stock mapping has changed/);
  currentMapping = true;
  fireEvent.click(openInventory);
  await screen.findByRole('heading', { name: 'Inventory', level: 1 });
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Tally company').value, branch.id);
  assert.equal(
    screen.getByRole<HTMLInputElement>('combobox', { name: 'Seller account' }).value,
    second.name,
  );
  const row = screen.getByRole('row', { name: new RegExp(base.sku + '.*North') });
  assert.equal(document.activeElement, row);
  assert.equal(within(row).getByRole<HTMLInputElement>('checkbox').checked, false);
  assert.equal(window.localStorage.getItem('stockbridge.inventory.listingsExpanded'), 'false');
});

test('returning to Inventory immediately loads an added account and its imported listings', async (t) => {
  let state: Snapshot = {
    ...initialState('demo', 'unused'),
    mode: 'live',
    accounts: [],
    listings: [],
  };
  const account: MarketplaceAccount = {
    id: 'new-account',
    name: 'New store',
    marketplace: 'flipkart',
    sellerId: 'new-seller',
    lastRefreshedAt: null,
    connection: disconnectedFlipkart,
  };
  const listing: MarketplaceListingView = {
    id: 'marketplace-listing',
    accountId: account.id,
    sellerId: account.sellerId!,
    productId: 'imported-product',
    sku: 'IMPORTED-TYRE',
    title: 'Imported tyre',
    imageUrl: null,
    status: 'ACTIVE',
    mrp: 1200,
    sellingPrice: 1000,
    locations: [{ id: 'warehouse-1', quantity: 4, status: 'ENABLED' }],
    observedAt: '2026-11-18T10:00:00Z',
    version: 1,
    stockPolicies: [],
  };
  let imported = false;
  let stateReads = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      const path = String(input);
      if (path === '/api/state') {
        stateReads++;
        assert.equal(options?.method, undefined);
        return response(state);
      }
      if (path === '/api/marketplaces') return response({ accounts: [] });
      if (path === '/api/marketplaces/add') {
        state = {
          ...state,
          accounts: [
            {
              id: account.id,
              name: account.name,
              marketplace: 'flipkart',
              status: 'not-connected',
            },
          ],
        };
        return response(account);
      }
      if (path.startsWith('/api/marketplaces/listings?'))
        return response({
          listings: imported ? [listing] : [],
          total: imported ? 1 : 0,
          page: 1,
          pageSize: 20,
          lastRefreshedAt: imported ? listing.observedAt : null,
          changes: [],
        });
      assert.equal(path, '/api/marketplaces/refresh');
      assert.deepEqual(JSON.parse(String(options?.body)), { accountId: account.id });
      imported = true;
      state = {
        ...state,
        listings: [
          {
            id: 'inventory-listing',
            accountId: account.id,
            sku: listing.sku,
            title: listing.title,
            location: 'warehouse-1',
            itemId: null,
            packSize: null,
            packEvidence: 'Pack evidence has not been verified.',
            verified: false,
            observed: 4,
            observedAt: listing.observedAt,
            policy: 'auto',
            remaining: null,
            paused: false,
            version: 1,
          },
        ],
      };
      return response({ account: { ...account, lastRefreshedAt: listing.observedAt } });
    },
  );
  render(<App />);
  await screen.findByRole('heading', { name: 'Inventory' });
  fireEvent.click(screen.getByRole('button', { name: 'Marketplaces' }));
  await screen.findByRole('heading', { name: 'Add your first marketplace account' });
  fireEvent.click(screen.getByRole('button', { name: 'Add account' }));
  fireEvent.click(screen.getByRole('button', { name: /Flipkart/ }));
  fireEvent.change(screen.getByLabelText('Account name'), { target: { value: account.name } });
  fireEvent.change(screen.getByLabelText('Application ID'), { target: { value: 'test-id' } });
  fireEvent.change(screen.getByLabelText('Application Secret'), {
    target: { value: 'test-secret' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save without verification' }));
  const tile = await screen.findByRole('article', { name: account.name });
  fireEvent.click(within(tile).getByRole('button', { name: 'Open listings' }));
  await waitFor(() =>
    assert.equal(
      (screen.getByRole('button', { name: 'Refresh listings' }) as HTMLButtonElement).disabled,
      false,
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Refresh listings' }));
  await screen.findByText(listing.title);
  assert.equal(stateReads, 1);

  fireEvent.click(screen.getByRole('button', { name: /^Inventory/ }));
  await screen.findByDisplayValue(account.name);
  assert.equal(stateReads, 2);
  assert.equal(screen.getByLabelText<HTMLInputElement>('Seller account').value, account.name);
  const parent = screen.getByRole('row', { name: /Bridgestone Sturdo/ });
  fireEvent.click(within(parent).getByRole('button', { name: 'Map listing' }));
  const dialog = screen.getByRole('dialog', { name: 'Map an existing listing' });
  fireEvent.click(within(dialog).getByRole('combobox', { name: 'Listing' }));
  const destination = within(dialog).getByRole('option', { name: /IMPORTED-TYRE/ });
  assert.ok(within(destination).getByText(listing.title));
  assert.ok(within(destination).getByText('warehouse-1'));
});

test('Inventory offers brands from the company and pack sizes from its selected seller’s mapped listings', async (t) => {
  const state = initialState('demo', 'unused');
  const [main, branch] = state.companies;
  const otherSeller = { ...state.accounts[0], id: 'outlet', name: 'Outlet' };
  state.accounts.push(otherSeller);
  const listing = state.listings[0];
  for (const item of state.items.filter((item) => item.companyId === main.id)) {
    item.brand = item.id === listing.itemId ? '  ' : '';
  }
  state.listings = [
    { ...listing, packSize: null },
    { ...listing, id: 'unmapped', itemId: null, packSize: 3 },
    { ...listing, id: 'outlet-listing', accountId: otherSeller.id, packSize: 4 },
    state.listings.find((row) => row.sku === 'SAMPLE-BRANCH-1')!,
  ];
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart ' + state.accounts[0].name }));

  await screen.findByRole('checkbox', { name: 'Select ' + listing.sku });
  assert.equal(screen.queryByLabelText('Filter by brand'), null);
  assert.equal(screen.queryByLabelText('Filter by pack size'), null);
  fireEvent.click(screen.getByRole('combobox', { name: 'Seller account' }));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart Outlet' }));
  assert.equal(screen.queryByLabelText('Filter by brand'), null);
  const packs = screen.getByLabelText<HTMLSelectElement>('Filter by pack size');
  assert.deepEqual(
    Array.from(packs.options, (option) => option.text),
    ['All pack sizes', 'Set of 4'],
  );

  fireEvent.change(screen.getByLabelText('Tally company'), { target: { value: branch.id } });
  const brands = screen.getByLabelText<HTMLSelectElement>('Filter by brand');
  assert.deepEqual(
    Array.from(brands.options, (option) => option.text),
    ['All brands', 'CEAT'],
  );
  assert.equal(screen.queryByLabelText('Filter by pack size'), null);
});

test('refreshing Inventory clears a removed pack size from the table and bulk actions, even when the size returns', async (t) => {
  const state = initialState('demo', 'unused');
  const [single, pair] = state.listings;
  state.listings = [single, pair];
  const calculations: string[][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state') return response(state);
    if (url === '/api/inventory/refresh')
      return response({ ...state, refresh: { partial: false, message: 'Inventory refreshed.' } });
    assert.equal(url, '/api/calculate');
    calculations.push(JSON.parse(String(init?.body)).listingIds);
    return response({ ...state, calculation: [] });
  });
  render(<App />);

  const packs = await screen.findByLabelText<HTMLSelectElement>('Filter by pack size');
  fireEvent.change(packs, { target: { value: '2' } });
  assert.ok(screen.getByRole('checkbox', { name: 'Select ' + pair.sku }));
  assert.equal(screen.queryByRole('checkbox', { name: 'Select ' + single.sku }), null);

  pair.packSize = null;
  const refresh = screen.getByRole('button', { name: 'Refresh inventory' });
  await act(async () => fireEvent.click(refresh));
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Filter by pack size').value, '');
  assert.equal(screen.queryByRole('option', { name: 'Set of 2' }), null);
  assert.ok(screen.getByRole('checkbox', { name: 'Select ' + single.sku }));
  assert.ok(screen.getByRole('checkbox', { name: 'Select ' + pair.sku }));
  assert.equal(screen.queryByRole('button', { name: 'Clear filters' }), null);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Calculate' })));
  assert.deepEqual(calculations, [[single.id, pair.id]]);

  pair.packSize = 2;
  await act(async () => fireEvent.click(refresh));
  assert.ok(screen.getByRole('option', { name: 'Set of 2' }));
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Filter by pack size').value, '');
  assert.ok(screen.getByText('2 filtered listings'));
});

test('Inventory expands and collapses only matching stock items, preserving selection and unsaved quantities', async (t) => {
  t.after(() => window.localStorage.removeItem('stockbridge.inventory.listingsExpanded'));
  const state = initialState('demo', 'unused');
  const [ceat, mrf, , unmapped] = state.items;
  const listing = state.listings[0];
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);

  const table = within(await screen.findByRole('region', { name: 'Inventory table' }));
  const button = (name: string) => table.getByRole('button', { name });
  const filter = (value: string) =>
    fireEvent.change(table.getByLabelText('Search stock items and listings'), {
      target: { value },
    });
  const select = () =>
    table.getByRole<HTMLInputElement>('checkbox', { name: 'Select ' + listing.sku });
  const quantity = { name: 'Proposed stock for ' + listing.sku };

  fireEvent.click(select());
  fireEvent.change(table.getByRole('spinbutton', quantity), { target: { value: '3' } });
  fireEvent.click(button('Collapse all'));
  assert.ok(button('Expand ' + ceat.name));
  assert.ok(button('Expand ' + mrf.name));
  assert.equal(table.queryByRole('spinbutton', quantity), null);
  assert.ok(button('Show unsaved edits'));

  filter(ceat.brand);
  fireEvent.click(button('Expand all'));
  assert.equal(table.getByRole<HTMLInputElement>('spinbutton', quantity).value, '3');
  assert.equal(select().checked, true);
  filter('');
  assert.ok(button('Collapse ' + ceat.name));
  assert.ok(button('Expand ' + mrf.name));
  fireEvent.click(button('Expand all'));
  assert.ok(button('Collapse ' + mrf.name));

  filter(ceat.brand);
  fireEvent.click(button('Collapse all'));
  filter('');
  assert.ok(button('Expand ' + ceat.name));
  assert.ok(button('Collapse ' + mrf.name));
  filter(unmapped.name);
  assert.ok(table.getByText(unmapped.name));
  assert.equal(table.queryByRole('button', { name: /^(Collapse|Expand) all$/ }), null);
});

test('a search with no matches disables bulk actions and can reset to all company listings', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => response(initialState('demo', 'unused')));
  render(<App />);
  await screen.findByRole('heading', { name: 'Inventory' });
  fireEvent.change(screen.getByLabelText('Search stock items and listings'), {
    target: { value: 'absent-stock' },
  });
  assert.ok(screen.getByRole('heading', { name: 'No matching items' }));
  assert.equal(screen.queryByRole('button', { name: /^(Collapse|Expand) all$/ }), null);
  assert.equal(
    (screen.getByRole('button', { name: 'Calculate' }) as HTMLButtonElement).disabled,
    true,
  );
  assert.ok(screen.getByText('0 filtered listings'));

  fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
  assert.equal(
    (screen.getByLabelText('Search stock items and listings') as HTMLInputElement).value,
    '',
  );
  assert.ok(screen.getByText('7 filtered listings'));
  assert.ok(screen.getByText('SAMPLE-CEAT-2-2'));
  assert.equal(screen.queryByText('SAMPLE-BRANCH-1'), null);
});

test('successful mapping closes the dialog and shows the listing under the chosen stock item', async (t) => {
  let state = initialState('demo', 'unused');
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/state') return response(state);
      assert.equal(String(input), '/api/mappings');
      assert.deepEqual(JSON.parse(String(options?.body)), {
        listingId: 'listing-9',
        itemId: 'item-d',
        confirmPackEvidence: true,
        expectedUnit: 'tyres',
        packSource: 'manual',
        packSize: 1,
        listingVersion: 1,
        sourceScope: 'company',
        tyreFloor: false,
        tyreAdvertise100: true,
      });
      state = {
        ...state,
        listings: state.listings.map((listing) =>
          listing.id === 'listing-9'
            ? {
                ...listing,
                itemId: 'item-d',
                packEvidence: 'Seller confirmed 1 Tally units per sale.',
              }
            : listing,
        ),
      };
      return response(state);
    },
  );
  render(<App />);
  const parent = await screen.findByRole('row', { name: /Bridgestone Sturdo/ });
  fireEvent.click(within(parent).getByRole('button', { name: 'Map listing' }));
  const dialog = screen.getByRole('dialog', { name: 'Map an existing listing' });
  fireEvent.click(within(dialog).getByRole('combobox', { name: 'Listing' }));
  fireEvent.click(within(dialog).getByRole('option', { name: /SAMPLE-UNMAPPED-1/ }));
  assert.equal(
    (within(dialog).getByRole('button', { name: 'Save mapping' }) as HTMLButtonElement).disabled,
    true,
  );
  const confirm = within(dialog).getByRole<HTMLInputElement>('checkbox', { name: /I confirm/ });
  const advertise100 = within(dialog).getByRole<HTMLInputElement>('checkbox', {
    name: 'Advertise 100 on Flipkart when at least 5 complete sets are available.',
  });
  assert.equal(advertise100.checked, false);
  fireEvent.click(confirm);
  fireEvent.click(advertise100);
  assert.equal(confirm.checked, false);
  fireEvent.click(confirm);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save mapping' }));

  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
  assert.ok(screen.getByText('SAMPLE-UNMAPPED-1'));
  assert.ok(screen.getByText('8 filtered listings'));
  assert.ok(screen.getByText('Mapping and Set of saved.'));
  assert.ok(screen.getByTitle('Seller confirmed 1 Tally unit per sale.'));
});

test('Flipkart unmapped listings start a seller-scoped mapping and let viewers browse only', async (t) => {
  const state = initialState('demo', 'unused');
  const listing = state.listings.find((row) => row.id === 'listing-9')!;
  state.listings.push({ ...listing, id: 'different', accountId: 'another', sku: 'OTHER-SKU' });
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    assert.equal(String(input), '/api/state');
    return response(state);
  });
  const app = render(<App />);
  async function browse() {
    fireEvent.click(await screen.findByRole('button', { name: 'Unmapped listings (1)' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Unmapped listings' }));
    fireEvent.click(dialog.getByRole('combobox', { name: 'Listing' }));
    assert.equal(dialog.queryByText('OTHER-SKU'), null);
    fireEvent.click(dialog.getByRole('option', { name: /SAMPLE-UNMAPPED-1/ }));
    return dialog;
  }
  const dialog = await browse();
  fireEvent.click(dialog.getByRole('combobox', { name: 'Tally stock item' }));
  fireEvent.click(dialog.getByRole('option', { name: /Bridgestone Sturdo/ }));
  const save = dialog.getByRole<HTMLButtonElement>('button', { name: 'Save mapping' });
  assert.ok(save.disabled);
  fireEvent.click(dialog.getByRole('checkbox', { name: /I confirm/ }));
  assert.ok(!save.disabled);
  app.unmount();
  state.viewer = true;
  render(<App />);
  const viewer = await browse();
  assert.equal(viewer.queryByRole('combobox', { name: 'Tally stock item' }), null);
  assert.equal(viewer.queryByRole('button', { name: 'Save mapping' }), null);
  fireEvent.click(viewer.getAllByRole('button', { name: 'Close' }).at(-1)!);
  assert.equal(screen.queryByRole('dialog'), null);
});

test('selected listings keep priority through zero draft, review, publication and readback', async (t) => {
  let state = initialState('demo', 'unused');
  const commands: string[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      const path = String(input);
      if (path === '/api/state') return response(state);
      commands.push(path);
      if (path === '/api/publish') {
        assert.deepEqual(JSON.parse(String(options?.body)), { reviewId: 'review-selected' });
        state = {
          ...state,
          proposals: [],
          listings: state.listings.map((listing) =>
            listing.id === 'listing-2' ? { ...listing, paused: true, observed: 0 } : listing,
          ),
        };
        return response({
          rows: [
            {
              listingId: 'listing-2',
              sku: 'SAMPLE-CEAT-2-2',
              status: 'confirmed',
              message: 'Readback confirmed zero.',
            },
          ],
        });
      }
      assert.deepEqual(JSON.parse(String(options?.body)), {
        companyId: 'demo-a',
        listingIds: ['listing-2'],
      });
      if (path === '/api/zero') {
        state = {
          ...state,
          proposals: [
            {
              listingId: 'listing-2',
              quantity: 0,
              calculated: 5,
              edited: true,
              itemVersion: 1,
              listingVersion: 1,
              ruleVersion: 'flipkart-tyres-v1',
              createdAt: '2026-11-08T00:00:00.000Z',
              stale: false,
            },
          ],
        };
        return response({ ...state, calculation: [{ listingId: 'listing-2', status: 'ready' }] });
      }
      assert.equal(path, '/api/review');
      const review: Review = {
        id: 'review-selected',
        companyId: 'demo-a',
        createdAt: '2026-11-08T00:00:00.000Z',
        publishingEnabled: true,
        rows: [
          {
            listingId: 'listing-2',
            sku: 'SAMPLE-CEAT-2-2',
            account: 'Sample seller',
            location: 'Sample warehouse',
            quantity: 0,
            observed: 5,
            policy: 'Tally sync paused',
            stale: false,
            problem: null,
          },
        ],
      };
      return response(review);
    },
  );
  render(<App />);
  await screen.findByRole('heading', { name: 'Inventory' });
  const setToZero = screen.getByRole<HTMLButtonElement>('button', { name: /Set to zero/ });
  assert.ok(setToZero.disabled);
  fireEvent.click(setToZero);
  assert.deepEqual(commands, []);
  fireEvent.click(screen.getByLabelText('Select SAMPLE-CEAT-2-2'));
  fireEvent.change(screen.getByLabelText('Filter by brand'), { target: { value: 'MRF' } });
  assert.ok(screen.getByText(/1 hidden by filters/));
  assert.equal(setToZero.disabled, false);
  fireEvent.click(setToZero);
  await screen.findByText(
    'Zero-stock drafts saved. Review and publish to pause Tally sync for these locations.',
  );
  fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Review proposed stock' });
  assert.ok(within(dialog).getByText('1 listing destination'));
  assert.ok(within(dialog).getByText('SAMPLE-CEAT-2-2'));
  assert.ok(within(dialog).getByText('Tally sync paused'));
  assert.equal(within(dialog).queryByText('SAMPLE-MRF-2'), null);
  assert.deepEqual(commands, ['/api/zero', '/api/review']);
  assert.equal(state.listings[1].observed, 5);
  assert.equal(state.listings[1].paused, false);
  assert.equal(state.listings[1].policy, 'auto');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Publish 1 eligible listing' }));
  await within(dialog).findByText('Readback confirmed zero.');
  assert.ok(within(dialog).getByText('confirmed'));
  assert.equal(within(dialog).queryByRole('button', { name: /Publish 1/ }), null);
  assert.deepEqual(commands, ['/api/zero', '/api/review', '/api/publish']);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Back to inventory' }));
  assert.equal(screen.queryByRole('dialog'), null);
  fireEvent.change(screen.getByLabelText('Filter by brand'), { target: { value: 'CEAT' } });
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  assert.ok(setToZero.disabled);
  fireEvent.click(setToZero);
  assert.deepEqual(commands, ['/api/zero', '/api/review', '/api/publish']);
  const row = screen.getByRole('row', { name: /SAMPLE-CEAT-2-2/ });
  assert.ok(within(row).getByRole('button', { name: /Resume sync/ }));
  assert.equal(within(row).queryByText('Auto'), null);
});

test('polling preserves the open review and each new review includes only destinations with a verified replacement', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const state = initialState('demo', 'unused');
  const listings = state.listings.slice(0, 4);
  const [first, second, matched, uncertain] = listings;
  state.companies[0].automation = true;
  first.syncPendingItemVersion = 1;
  first.automationStatus = 'Queued for a stock check';
  second.paused = true;
  const ids = listings.map((listing) => listing.id);
  const at = new Date().toISOString();
  state.proposals = listings.map((listing, index) => ({
    listingId: listing.id,
    quantity: [7, 1, 2, 3][index],
    calculated: [7, 1, 2, 3][index],
    itemVersion: 1,
    listingVersion: 1,
    ruleVersion: 'complete-packs-v1',
    createdAt: at,
    stale: false,
    edited: false,
  }));
  const scopes: string[][] = [];
  const published: string[] = [];
  let firstRetry = true;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state') return response(state);
    const body = JSON.parse(String(init?.body));
    if (url === '/api/review') {
      assert.equal(body.companyId, 'demo-a');
      if (scopes.length === 1 && firstRetry) {
        firstRetry = false;
        assert.deepEqual(body.listingIds, [first.id, second.id]);
        return response({ error: 'Could not load the latest quantities.' }, 503);
      }
      scopes.push(body.listingIds);
      return response({
        id: 'review-' + scopes.length,
        companyId: 'demo-a',
        createdAt: at,
        publishingEnabled: true,
        rows: (body.listingIds as string[]).map((id) => {
          const listing = listings.find((entry) => entry.id === id)!;
          const proposal = state.proposals.find((entry) => entry.listingId === id)!;
          return {
            listingId: id,
            sku: listing.sku,
            account: 'Seller',
            location: listing.location,
            observed: listing.observed,
            quantity: proposal.quantity,
            policy: 'Auto',
            problem: null,
            stale: false,
          };
        }),
      } satisfies Review);
    }
    assert.equal(url, '/api/publish');
    published.push(body.reviewId);
    const changed = (listing: typeof first, latestQuantity: number) => ({
      listingId: listing.id,
      sku: listing.sku,
      status: 'blocked',
      latestQuantity,
      message: 'Calculated stock changed.',
    });
    if (body.reviewId === 'review-1')
      return response({
        rows: [
          changed(first, 4),
          changed(second, 2),
          {
            listingId: matched.id,
            sku: matched.sku,
            status: 'unchanged',
            message: 'Already in sync.',
          },
          {
            listingId: uncertain.id,
            sku: uncertain.sku,
            status: 'uncertain',
            message: 'Check the previous update.',
          },
        ],
      });
    assert.equal(body.reviewId, 'review-2');
    state.proposals[0].quantity = 0;
    state.companies[0].automation = false;
    return response({
      rows: [
        changed(first, 0),
        {
          listingId: second.id,
          sku: second.sku,
          status: 'confirmed',
          message: 'Stock update confirmed.',
        },
      ],
    });
  });
  render(<App />);
  for (const listing of listings)
    fireEvent.click(await screen.findByLabelText('Select ' + listing.sku));
  fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
  const initial = await screen.findByRole('dialog', { name: 'Review proposed stock' });
  state.proposals[0].quantity = 4;
  state.proposals[1].quantity = 2;
  await act(async () => t.mock.timers.tick(15_000));
  assert.equal(
    (screen.getByLabelText('Proposed stock for ' + first.sku) as HTMLInputElement).value,
    '4',
  );
  assert.ok(within(initial).getByText('7'));
  assert.deepEqual(scopes, [ids]);
  assert.deepEqual(published, []);
  fireEvent.click(within(initial).getByRole('button', { name: 'Publish 4 eligible listings' }));
  const results = await findPublicationResults();
  assert.match(
    within(results).getByRole('status').textContent ?? '',
    /1 already matched · 2 changed since review · 1 uncertain/,
  );
  assert.ok(within(results).getByText('Latest calculated stock: 4'));
  assert.ok(within(results).getByText('Automatic updates · Queued for a stock check'));
  assert.ok(within(results).getByText('Tally sync is paused at this location.'));
  fireEvent.click(
    within(results).getByRole('button', { name: 'Review latest quantities (2 listings)' }),
  );
  assert.equal(
    (await within(results).findByRole('alert')).textContent?.trim(),
    'Could not load the latest quantities.',
  );
  assert.equal(within(results).queryByRole('button', { name: /^Publish/ }), null);
  fireEvent.click(
    within(results).getByRole('button', { name: 'Review latest quantities (2 listings)' }),
  );
  const latest = await screen.findByRole('dialog', { name: 'Review proposed stock' });
  assert.deepEqual(scopes, [ids, [first.id, second.id]]);
  assert.deepEqual(published, ['review-1']);
  assert.ok(within(latest).getByText('4'));
  assert.equal(within(latest).queryByText(matched.sku), null);
  assert.equal(within(latest).queryByText(uncertain.sku), null);
  fireEvent.click(within(latest).getByRole('button', { name: 'Publish 2 eligible listings' }));
  const next = await screen.findByRole('button', { name: 'Review latest quantity (0)' });
  assert.ok(screen.getByText('Company sync is off.'));
  assert.equal(screen.queryByRole('button', { name: /^Publish \d/ }), null);
  fireEvent.click(next);
  const zero = await screen.findByRole('dialog', { name: 'Review proposed stock' });
  assert.deepEqual(scopes, [ids, [first.id, second.id], [first.id]]);
  assert.ok(within(zero).getByText('0'));
  assert.ok(within(zero).getByText('Auto'));
  assert.equal(within(zero).queryByText('Tally sync paused'), null);
  assert.deepEqual(published, ['review-1', 'review-2']);
});

test('company activation reviews every seller across filters and requires a fresh explicit decision after a trial', async (t) => {
  const state = initialState('demo', 'unused');
  state.mode = 'live';
  const company = state.companies[0];
  company.automation = false;
  let previews = 0;
  const writes: string[] = [];
  const rows = [
    {
      listingId: 'trial-a',
      sku: 'TRIAL',
      accountId: 'a',
      account: 'Seller A',
      location: 'North',
      observed: 3,
      proposed: 5,
      status: 'ready',
      reason: null,
      itemName: 'Tyre',
    },
    {
      listingId: 'same-b',
      sku: 'PAIR',
      accountId: 'b',
      account: 'Seller B',
      location: 'South',
      observed: 0,
      proposed: 0,
      status: 'ready',
      reason: null,
      itemName: 'Pair',
    },
    {
      listingId: 'saved-b',
      sku: 'SAVED',
      accountId: 'b',
      account: 'Seller B',
      location: 'West',
      observed: 5,
      proposed: 10,
      status: 'saved',
      oldestSavedAt: '2026-11-15T10:00:00.000Z',
      reason: null,
      itemName: 'Tyre',
    },
    {
      listingId: 'blocked-b',
      sku: 'UNKNOWN',
      accountId: 'b',
      account: 'Seller B',
      location: 'West',
      observed: 2,
      proposed: null,
      status: 'waiting',
      reason: 'Verify Set of.',
      itemName: 'Tyre',
    },
    {
      listingId: 'paused-a',
      sku: 'PAUSED',
      accountId: 'a',
      account: 'Seller A',
      location: 'East',
      observed: 1,
      proposed: null,
      status: 'paused',
      reason: 'Paused by the seller.',
      itemName: 'Tyre',
    },
  ];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === '/api/state') return response(state);
    const body = JSON.parse(String(init?.body));
    if (String(input) === '/api/automation/preview') {
      assert.deepEqual(body, { companyId: company.id });
      return response({
        id: 'preview-' + ++previews,
        companyId: company.id,
        companyName: company.name,
        rows,
      });
    }
    writes.push(String(input));
    if (String(input) === '/api/automation/trial') {
      assert.deepEqual(body, {
        companyId: company.id,
        previewId: 'preview-1',
        listingId: 'trial-a',
      });
      assert.equal(company.automation, false);
      rows[0].observed = 5;
      return response({
        listingId: 'trial-a',
        sku: 'TRIAL',
        status: 'confirmed',
        message: 'Readback confirmed five.',
      });
    }
    assert.equal(String(input), '/api/automation');
    const expected = !company.automation;
    assert.deepEqual(body, {
      companyId: company.id,
      enabled: expected,
      ...(expected && { previewId: 'preview-2' }),
    });
    company.automation = expected;
    return response(state);
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review automatic updates' }));
  const review = await screen.findByRole('dialog', { name: 'Review automatic updates' });
  assert.ok(within(review).getByRole('heading', { name: 'Seller B' }));
  assert.ok(within(review).getByText('Verify Set of.'));
  assert.ok(within(review).getByText('2 would change'));
  assert.ok(within(review).getByText(/including increases/));
  assert.ok(within(review).getByText(/Oldest input/));
  assert.ok(within(review).getByText('Already matches'));
  assert.deepEqual(writes, []);
  fireEvent.click(within(review).getByRole('button', { name: 'Try one listing' }));
  assert.equal(within(review).queryByRole('button', { name: /Choose SAVED/ }), null);
  assert.ok(within(review).getByText('Fresh check required'));
  fireEvent.click(
    within(review).getByRole('button', { name: 'Choose TRIAL at North for Seller A' }),
  );
  assert.equal(within(review).queryByText('PAIR'), null);
  assert.deepEqual(writes, []);
  fireEvent.click(within(review).getByRole('button', { name: 'Publish this listing once' }));
  await within(review).findByText('Readback confirmed five.');
  assert.equal(within(review).queryByRole('button', { name: /Publish this/ }), null);
  assert.equal(within(review).queryByRole('button', { name: /Enable automatic/ }), null);
  fireEvent.click(within(review).getByRole('button', { name: 'Refresh company preview' }));
  await within(review).findByText('1 would change');
  fireEvent.click(
    within(review).getByRole('button', { name: 'Enable automatic updates for this company' }),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Turn off automatic updates' }));
  await screen.findByRole('button', { name: 'Review automatic updates' });
  assert.deepEqual(writes, ['/api/automation/trial', '/api/automation', '/api/automation']);
});

test('an uncertain one-listing trial offers readback and requires a new preview before any other approval', async (t) => {
  const state = initialState('demo', 'unused');
  const company = state.companies[0];
  company.automation = false;
  const row = {
    listingId: 'one',
    sku: 'ONE',
    accountId: 'acct',
    account: 'Store',
    location: 'Office',
    itemName: 'Tyre',
    status: 'ready',
    reason: null,
    observed: 0,
    proposed: 5,
  };
  let writes = 0;
  let previews = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) === '/api/state') return response(state);
    if (String(input) === '/api/automation/preview')
      return response({
        id: 'review-' + ++previews,
        companyId: company.id,
        companyName: company.name,
        rows: [
          writes
            ? {
                ...row,
                status: 'waiting',
                proposed: null,
                reason: 'Check the previous update result.',
              }
            : row,
        ],
      });
    assert.equal(String(input), '/api/automation/trial');
    writes++;
    return response({
      listingId: row.listingId,
      sku: row.sku,
      status: 'uncertain',
      message: 'Readback is unavailable.',
    });
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Try one listing' }));
  const dialog = await screen.findByRole('dialog', { name: 'Try one listing' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Choose ONE at Office for Store' }));
  const confirm = within(dialog).getByRole('button', { name: 'Simulate this listing once' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await within(dialog).findByText('Check the update result');
  assert.ok(within(dialog).getByText(/Open this SKU in Marketplaces/));
  assert.equal(
    within(dialog).queryByRole('button', { name: /Simulate this listing once|Enable automatic/ }),
    null,
  );
  fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh company preview' }));
  await within(dialog).findByText('Check the previous update result.');
  assert.equal(
    (within(dialog).getByRole('button', { name: 'Try one listing' }) as HTMLButtonElement).disabled,
    true,
  );
  assert.equal(writes, 1);
  assert.equal(company.automation, false);
});

test('pausing targets one listing while preserving its limited-sales policy', async (t) => {
  let state = initialState('demo', 'unused');
  state.listings.find((row) => row.id === 'listing-6')!.paused = false;
  const pauses: boolean[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/state') return response(state);
      assert.equal(String(input), '/api/pause');
      const body = JSON.parse(String(options?.body));
      assert.deepEqual(body, {
        companyId: 'demo-a',
        listingIds: ['listing-6'],
        listingVersion: state.listings.find((row) => row.id === 'listing-6')!.version,
        paused: true,
      });
      pauses.push(body.paused);
      state = {
        ...state,
        listings: state.listings.map((listing) =>
          listing.id === 'listing-6' ? { ...listing, paused: body.paused } : listing,
        ),
      };
      return response(state);
    },
  );
  render(<App />);
  const row = await screen.findByRole('row', { name: /SAMPLE-MRF-2/ });
  fireEvent.click(await within(row).findByRole('button', { name: 'Pause automation' }));
  await within(row).findByRole('button', { name: /Resume sync for SAMPLE-MRF-2/ });
  assert.deepEqual(pauses, [true]);
  const listing = state.listings.find((value) => value.id === 'listing-6')!;
  assert.equal(listing.policy, 'limited');
  assert.equal(listing.remaining, 1);
  assert.equal(listing.observed, 1);
});

for (const blocked of [false, true]) {
  test(`row Resume sync shows ${blocked ? 'the calculation issue' : 'fresh proposed stock'} and keeps the location paused`, async (t) => {
    const state = initialState('demo', 'unused');
    const listing = state.listings.find((row) => row.sku === 'SAMPLE-CEAT-2-2')!;
    listing.paused = true;
    const proposed = {
      listingId: listing.id,
      quantity: 0,
      calculated: 0,
      edited: true,
      itemVersion: 1,
      listingVersion: listing.version,
      ruleVersion: 'flipkart-tyres-v1',
      createdAt: '2026-11-08T00:00:00.000Z',
      stale: false,
    };
    if (!blocked) state.proposals = [proposed];
    const issue = 'Check the stock balance in Tally.';
    let resumes = 0;
    const pending = pendingResponse();
    t.mock.method(
      globalThis,
      'fetch',
      async (path: string | URL | Request, options?: RequestInit) => {
        if (String(path) === '/api/state') return response(state);
        assert.equal(String(path), '/api/pause');
        const body = JSON.parse(String(options?.body));
        assert.deepEqual(body.listingIds, [listing.id]);
        assert.equal(body.paused, false);
        resumes++;
        if (blocked) listing.proposalIssue = issue;
        else
          state.proposals = [
            {
              ...proposed,
              quantity: 5,
              calculated: 5,
              edited: false,
              resumeOnPublish: true,
              listingVersion: listing.version,
            },
          ];
        return pending.promise;
      },
    );
    render(<App />);
    const field = await screen.findByLabelText('Proposed stock for SAMPLE-CEAT-2-2');
    const row = within(field.closest('tr')!);
    const input = () => row.getByRole('spinbutton') as HTMLInputElement;
    fireEvent.change(input(), { target: { value: '9' } });
    fireEvent.click(row.getByRole('button', { name: /Resume sync/ }));
    const calculate = screen.getByRole<HTMLButtonElement>('button', { name: 'Calculate' });
    assert.equal(calculate.disabled, true);
    assert.equal(calculate.querySelector('.spin'), null);
    await act(async () =>
      pending.resolve(
        response({
          ...state,
          calculation: [
            {
              listingId: listing.id,
              status: blocked ? 'blocked' : 'ready',
              reason: blocked ? issue : undefined,
            },
          ],
        }),
      ),
    );
    await (blocked
      ? row.findByText(/Check the stock balance in Tally.*Resume sync to retry/)
      : row.findByText('Publishing resumes Tally sync'));
    assert.equal(input().value, blocked ? '' : '5');
    assert.ok(row.getByText('Tally sync paused'));
    assert.equal(row.queryByRole('button', { name: 'Pause automation' }), null);
    await waitFor(() => {
      assert.ok(!screen.queryByText(/unsaved quantity edit/i), 'Resume clears the unsaved edit');
    });
    assert.equal(resumes, 1);
  });
}

test('failed inventory refresh retains stock and retries the selected company and seller', async (t) => {
  const state = initialState('demo', 'unused');
  let refreshes = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/state') return response(state);
      assert.equal(String(input), '/api/inventory/refresh');
      assert.deepEqual(JSON.parse(String(options?.body)), {
        background: true,
        companyId: 'demo-b',
        accountId: 'flipkart-primary',
      });
      refreshes++;
      return refreshes === 1
        ? response({ error: 'Tally is offline. Saved observations were retained.' }, 503)
        : response({
            ...state,
            refresh: { partial: false, message: 'Stock and listings refreshed.' },
          });
    },
  );
  render(<App />);
  await screen.findByRole('heading', { name: 'Inventory' });
  fireEvent.change(screen.getByLabelText('Tally company'), { target: { value: 'demo-b' } });
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart ' + state.accounts[0].name }));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
  assert.match((await screen.findByRole('alert')).textContent ?? '', /Tally is offline/);
  assert.ok(screen.getByText('SAMPLE-BRANCH-1'));
  assert.ok(within(screen.getByRole('row', { name: /SAMPLE-BRANCH-1/ })).getByText('20'));

  assert.equal(screen.queryByRole('button', { name: 'Retry refresh' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
  await screen.findByText('Stock and listings refreshed.');
  assert.equal(refreshes, 2);
  assert.equal(screen.queryByRole('alert'), null);
});

test('first inventory discovery keeps its partial result and can retry for the discovered company', async (t) => {
  const discovered = initialState('demo', 'unused');
  const submitted: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state')
      return response({ ...discovered, companies: [], items: [], listings: [] });
    assert.equal(url, '/api/inventory/refresh');
    submitted.push(JSON.parse(String(init?.body)));
    return response({
      ...discovered,
      refresh:
        submitted.length === 1
          ? { partial: true, message: 'Tally discovered the company. Listings need attention.' }
          : { partial: false, message: 'Stock and listings refreshed.' },
    });
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh inventory' }));
  const alert = await screen.findByRole('alert');
  assert.ok(within(alert).getByText('Tally discovered the company. Listings need attention.'));
  assert.ok(alert.classList.contains('warning'));
  assert.equal(screen.queryByRole('button', { name: 'Retry refresh' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
  await screen.findByText('Stock and listings refreshed.');
  const accountId = discovered.accounts[0].id;
  assert.deepEqual(submitted, [
    { accountId, background: true },
    { companyId: discovered.companies[0].id, accountId, background: true },
  ]);
});

test('Inventory shows saved source check times for the selected company and seller after refresh and navigation', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const state = initialState('demo', 'unused');
  const [main, branch] = state.companies;
  const first = state.accounts[0];
  const item = state.items[0];
  const tallyAt = '2026-03-10T10:00:00.000Z';
  const listingsAt = '2026-03-10T10:01:00.000Z';
  const ordersThrough = '2026-03-10T10:02:00.000Z';
  const itemOnly = '2026-03-10T10:10:00.000Z';
  main.lastSuccess = tallyAt;
  main.stockIssue = 'read-failed';
  branch.lastSuccess = null;
  branch.stockIssue = 'not-checked';
  first.lastRefreshedAt = listingsAt;
  const outlet = { ...first, id: 'outlet', name: 'Outlet', lastRefreshedAt: null };
  state.accounts.push(outlet);
  state.inventoryReservations = {
    [main.id]: {
      items: {
        [item.id]: {
          checkedAt: itemOnly,
          itemVersion: item.version,
          physical: item.physical!,
          unit: item.unit,
          keepBackUnits: 0,
          units: 0,
          bySeller: [],
        },
      },
      issues: {},
      lastSuccessfulAt: ordersThrough,
      attemptedAt: itemOnly,
      latestWholeCheckFailed: true,
    },
  };
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state') return response(state);
    assert.equal(url, '/api/inventory/refresh');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      background: true,
      companyId: branch.id,
      accountId: outlet.id,
    });
    branch.lastSuccess = itemOnly;
    delete branch.stockIssue;
    state.accounts[1].lastRefreshFailed = true;
    state.inventoryReservations![branch.id] = { items: {}, issues: {}, lastSuccessfulAt: itemOnly };
    return response({
      ...state,
      refresh: { partial: true, message: 'Outlet listings could not be refreshed.' },
    });
  });
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart ' + state.accounts[0].name }));
  await screen.findByRole('group', { name: 'Inventory check times' });
  const checks = () => within(screen.getByRole('group', { name: 'Inventory check times' }));
  function checkReceipt(index: number, action: string, at: string | null, failed = false) {
    const definition = checks().getAllByRole('definition')[index];
    const time = definition.querySelector('time');
    if (at) {
      assert.ok(definition.textContent?.includes(action));
      assert.equal(time?.dateTime, at);
      assert.equal(time?.textContent, formatDateTime(at));
    } else {
      assert.match(definition.textContent!, /No successful check yet/i);
      assert.equal(time, null);
    }
    assert.equal(definition.textContent?.includes('Latest check failed'), failed);
  }
  checkReceipt(0, 'Last read', tallyAt, true);
  checkReceipt(1, 'Listings last refreshed', listingsAt);
  checkReceipt(2, 'Flipkart orders checked through', ordersThrough, true);
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart Outlet' }));
  const sellerTerm = checks().getAllByRole('term')[1];
  assert.ok(within(sellerTerm).getByText(outlet.name));
  assert.ok(within(sellerTerm).getByRole('img', { name: 'Flipkart' }));
  assert.match(sellerTerm.textContent!, /listings/i);
  checkReceipt(0, 'Last read', tallyAt, true);
  checkReceipt(1, 'Listings last refreshed', null);
  checkReceipt(2, 'Flipkart orders checked through', ordersThrough, true);
  fireEvent.change(screen.getByLabelText('Tally company'), { target: { value: branch.id } });
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart Outlet' }));
  checkReceipt(0, 'Last read', null);
  checkReceipt(1, 'Listings last refreshed', null);
  checkReceipt(2, 'Flipkart orders checked through', null);
  const outletAt = '2026-03-10T10:05:00.000Z';
  state.accounts[1].lastRefreshedAt = outletAt;
  await act(async () => t.mock.timers.tick(15_000));
  checkReceipt(1, 'Listings last refreshed', outletAt);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory' })));
  fireEvent.click(screen.getByRole('button', { name: 'Activity' }));
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  checkReceipt(0, 'Last read', itemOnly);
  checkReceipt(1, 'Listings last refreshed', outletAt, true);
  checkReceipt(2, 'Flipkart orders checked through', itemOnly);
});

test('background Flipkart work leaves Tally discovery usable and reports a later failure only in its scope', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const state = initialState('demo', 'unused');
  const progress = {
    id: 'manual',
    message: 'Refreshing Flipkart listings…',
    pending: true,
    partial: false,
  };
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/state') return response({ ...state, inventoryRefreshes: [progress] });
    if (url === '/api/flipkart/connection') return response(disconnectedFlipkart);
    assert.equal(url, '/api/inventory/refresh');
    requests++;
    return response({
      ...state,
      inventoryRefreshes: [progress],
      refresh: { message: 'Stock read completed.', partial: false, backgroundId: 'manual' },
    });
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh inventory' }));
  await screen.findByText('Stock read completed.');
  assert.ok(screen.getByText(progress.message));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory' })));
  assert.equal(requests, 2);
  fireEvent.click(screen.getByRole('button', { name: 'Connections' }));
  assert.equal(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Check & discover companies' }).disabled,
    false,
  );
  Object.assign(progress, {
    pending: false,
    partial: true,
    message: 'Seller catalogue unavailable.',
  });
  await act(async () => t.mock.timers.tick(15_000));
  progress.id = 'other-tab';
  await act(async () => t.mock.timers.tick(15_000));
  // Inventory stays mounted while hidden. Only visible alerts belong to Connections.
  assert.equal(screen.queryByRole('alert')?.textContent, undefined);
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  assert.match(
    screen.getByRole('alert').textContent!,
    /Stock read completed. Seller catalogue unavailable/,
  );
  assert.ok(screen.getByRole('alert').classList.contains('warning'));
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss refresh result' }));
  assert.equal(screen.queryByRole('alert'), null);
});

test('inventory refresh feedback stays with the initiating company and seller', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items[0];
  const checkedAt = '2026-03-10T10:00:00.000Z';
  for (const company of state.companies) company.stockTrackingFrom = checkedAt;
  state.inventoryReservations = {
    [item.companyId]: {
      items: {
        [item.id]: {
          itemVersion: item.version,
          physical: item.physical!,
          unit: item.unit,
          keepBackUnits: 0,
          units: 2,
          checkedAt,
          bySeller: [{ accountId: state.accounts[0].id, units: 2 }],
        },
      },
      issues: {},
    },
  };
  const pending = pendingResponse();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/state') return response(state);
    assert.equal(url, '/api/inventory/refresh');
    requests++;
    return pending.promise;
  });
  render(<App />);
  const button = await screen.findByRole('button', { name: 'Refresh inventory' });
  button.focus();
  fireEvent.click(button);
  assert.ok(screen.getByRole('button', { name: 'Refreshing inventory…' }));
  const row = within(screen.getByText(item.name).closest('tr')!);
  assert.ok(row.getByText('Checking reservations…'));
  assert.ok(row.getByRole('button', { name: '2 reserved' }));
  assert.ok(row.getByText('Orders checked through ' + formatDateTime(checkedAt)));
  assert.equal(document.activeElement, button);
  assert.ok(screen.getByRole('row', { name: /SAMPLE-CEAT-2-2/ }));
  fireEvent.click(button);
  fireEvent.change(screen.getByLabelText('Tally company'), { target: { value: 'demo-b' } });
  assert.ok(screen.getByRole('button', { name: 'Refresh inventory' }));
  assert.equal(screen.queryByText('Checking reservations…'), null);
  await act(async () =>
    pending.resolve(
      response({ ...state, refresh: { partial: true, message: 'Seller catalogue unavailable.' } }),
    ),
  );
  assert.equal(screen.queryByRole('alert'), null);
  fireEvent.change(screen.getByLabelText('Tally company'), { target: { value: 'demo-a' } });
  assert.equal(screen.queryByText('Checking reservations…'), null);
  assert.ok(screen.getByRole('button', { name: '2 reserved' }));
  const alert = screen.getByRole('alert');
  assert.ok(within(alert).getByText('Seller catalogue unavailable.'));
  assert.equal(screen.queryByRole('button', { name: 'Retry refresh' }), null);
  const dismiss = within(alert).getByRole('button', { name: 'Dismiss refresh result' });
  dismiss.focus();
  fireEvent.click(dismiss);
  assert.equal(screen.queryByRole('alert'), null);
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'Refresh inventory' }));
  assert.equal(requests, 1);
});

for (const view of ['Inventory', 'Connections'] as const) {
  test(`${view} reports an offline refresh snapshot as failure and retains saved stock`, async (t) => {
    const state = initialState('demo', 'unused');
    state.mode = 'live';
    state.connection.tally = 'online';
    const failure =
      'Tally could not provide a verified snapshot. Check that Tally is open, its HTTP server is enabled, and the intended company is loaded. Previous observations are retained.';
    let refreshes = 0;
    t.mock.method(
      globalThis,
      'fetch',
      async (input: string | URL | Request, options?: RequestInit) => {
        if (String(input) === '/api/state') return response(state);
        if (String(input) === '/api/flipkart/connection') return response(disconnectedFlipkart);
        assert.equal(
          String(input),
          view === 'Inventory' ? '/api/inventory/refresh' : '/api/refresh',
        );
        assert.deepEqual(
          JSON.parse(String(options?.body)),
          view === 'Inventory'
            ? { companyId: 'demo-a', accountId: 'flipkart-primary', background: true }
            : { discoveryOnly: true },
        );
        refreshes++;
        return response({
          ...state,
          ...(view === 'Inventory' && {
            refresh: {
              partial: refreshes === 1,
              message: refreshes === 1 ? failure : 'Stock and listings refreshed.',
            },
          }),
          connection: {
            ...state.connection,
            tally: refreshes === 1 ? 'offline' : 'online',
            message: refreshes === 1 ? failure : 'Stock observations refreshed.',
          },
        });
      },
    );
    render(<App />);
    await screen.findByRole('heading', { name: 'Inventory' });
    if (view === 'Connections')
      fireEvent.click(screen.getByRole('button', { name: 'Connections' }));
    const action = view === 'Inventory' ? 'Refresh inventory' : 'Check & discover companies';
    fireEvent.click(screen.getByRole('button', { name: action }));

    await waitFor(() =>
      assert.match(
        screen.queryByRole('alert')?.textContent ?? '',
        /Tally could not provide a verified snapshot/,
      ),
    );
    assert.equal(
      screen.queryByText('Refresh completed. Saved observations are shown below.'),
      null,
    );
    assert.equal(screen.queryByText('Tally connection check completed.'), null);
    assert.ok(screen.getByText('Tally offline'));

    if (view === 'Connections') fireEvent.click(screen.getByRole('button', { name: /^Inventory/ }));
    const listing = screen.getByRole('row', { name: /SAMPLE-CEAT-2-2/ });
    assert.ok(within(listing).getByText('5'));
    if (view === 'Connections')
      fireEvent.click(screen.getByRole('button', { name: 'Connections' }));
    fireEvent.click(screen.getByRole('button', { name: action }));
    await screen.findAllByText(
      view === 'Inventory' ? 'Stock and listings refreshed.' : 'Stock observations refreshed.',
    );
    assert.equal(screen.queryByRole('alert'), null);
    assert.ok(screen.getByText('Tally connected'));
    assert.equal(refreshes, 2);
  });
}
test('failed mapping keeps the dialog, selected listing and confirmation available for correction', async (t) => {
  const state = initialState('demo', 'unused');
  let mappingAttempts = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      const path = String(input);
      if (path === '/api/state') return response(state);
      if (path === '/api/mappings') {
        mappingAttempts++;
        assert.equal(options?.method, 'POST');
        assert.deepEqual(JSON.parse(String(options?.body)), {
          listingId: 'listing-9',
          itemId: 'item-d',
          confirmPackEvidence: true,
          expectedUnit: 'tyres',
          packSource: 'manual',
          packSize: 1,
          listingVersion: 1,
          sourceScope: 'company',
          tyreFloor: false,
          tyreAdvertise100: false,
        });
        return response({ error: 'Pack evidence changed. Check the listing again.' }, 409);
      }
      return response({ error: 'Unexpected request in this scenario.' }, 501);
    },
  );

  render(<App />);
  const parent = await screen.findByRole('row', { name: /Bridgestone Sturdo/ });
  fireEvent.click(within(parent).getByRole('button', { name: 'Map listing' }));
  const dialog = screen.getByRole('dialog', { name: 'Map an existing listing' });
  fireEvent.click(within(dialog).getByRole('combobox', { name: 'Listing' }));
  fireEvent.click(within(dialog).getByRole('option', { name: /SAMPLE-UNMAPPED-1/ }));
  const confirmation = within(dialog).getByRole('checkbox', { name: /I confirm/ });
  fireEvent.click(confirmation);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save mapping' }));

  const alert = await within(dialog).findByRole('alert');
  assert.match(alert.textContent ?? '', /Pack evidence changed/);
  assert.equal(screen.getByRole('dialog', { name: 'Map an existing listing' }), dialog);
  assert.ok(
    within(dialog)
      .getByRole('group', { name: 'Selected listing' })
      .textContent?.includes('SAMPLE-UNMAPPED-1'),
  );
  assert.equal((confirmation as HTMLInputElement).checked, true);
  assert.equal(mappingAttempts, 1);
});

async function openStockInventory(
  t: TestContext,
  observed: Array<number | null>,
  setup?: (state: Snapshot) => void,
) {
  const f = serverFixture(t);
  const listings = f.store.update((state) => {
    state.items = state.items.filter((item) => item.id === 'item-a');
    state.items[0].physical = 0;
    state.listings = state.listings
      .filter((row) => row.itemId === 'item-a')
      .slice(0, observed.length);
    for (const [index, row] of state.listings.entries()) {
      row.observed = observed[index];
      if (row.observed === null) row.observedAt = null;
      row.paused = false;
    }
    setup?.(state);
    return state.listings;
  });
  const markets = new MarketplaceService(f.store, f.folder);
  const inventory = new InventoryService(f.store, { marketplaces: markets });
  const app = createApp(inventory, f.folder, undefined, undefined, markets);
  const address = await listen(app);
  const dispose = async () => {
    await close(app);
    inventory.stop();
    await inventory.idle();
    markets.stop();
    await markets.idle();
  };
  const send = globalThis.fetch;
  const requests = t.mock.method(globalThis, 'fetch', (path: string, init?: RequestInit) =>
    send(new URL(path, address), init),
  );
  const view = render(<App />);
  return { listings, requests, view, store: f.store, [Symbol.asyncDispose]: dispose };
}

test('five calculated zeros already observed on Flipkart stay out of review after Calculate, repeat and reload', async (t) => {
  await using workspace = await openStockInventory(t, [0, 0, 0, 0, 0]);
  const { listings, requests, view } = workspace;
  for (let attempt = 0; attempt < 2; attempt++) {
    fireEvent.click(await screen.findByRole('button', { name: 'Calculate' }));
    await screen.findByText('5 match the last Flipkart check · 0 to publish');
    assert.equal(
      requests.mock.calls.filter((call) => call.arguments[0] === '/api/calculate').length,
      attempt + 1,
    );
    assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: /Review changes/ }).disabled);
  }
  view.unmount();
  render(<App />);
  for (const listing of listings) {
    const checkbox = await screen.findByRole('checkbox', { name: 'Select ' + listing.sku });
    const row = within(checkbox.closest('tr')!);
    assert.equal(
      row.getByLabelText<HTMLInputElement>('Proposed stock for ' + listing.sku).value,
      '0',
    );
    assert.ok(row.getByText('Matches the last Flipkart check'));
    fireEvent.click(row.getByLabelText('Actions for ' + listing.sku));
    assert.ok(row.getByRole<HTMLButtonElement>('button', { name: 'Review proposal' }).disabled);
  }
  assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: /Review changes/ }).disabled);
  fireEvent.click(screen.getByRole('button', { name: /Show saved proposals, 0/ }));
  assert.equal(screen.queryByRole('checkbox', { name: 'Select ' + listings[0].sku }), null);
  assert.equal(
    requests.mock.calls.some((call) =>
      ['/api/review', '/api/publish'].includes(String(call.arguments[0])),
    ),
    false,
  );
});

test('bulk Set to zero prepares only selected eligible drafts and identifies a selected pickup needing pack confirmation', async (t) => {
  await using workspace = await openStockInventory(t, [5, 3, 4], (state) => {
    state.listings[1].verified = false;
  });
  const [eligible, blocked, unselected] = workspace.listings;
  for (const listing of [eligible, blocked])
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select ' + listing.sku }));
  fireEvent.click(screen.getByRole('button', { name: /Set to zero/ }));
  await screen.findByText(/1 draft ready.*1 listing needs Set of confirmation/);
  const zeroCalls = workspace.requests.mock.calls.filter(
    (call) => call.arguments[0] === '/api/zero',
  );
  assert.equal(zeroCalls.length, 1);
  assert.deepEqual(
    JSON.parse(String(zeroCalls[0].arguments[1]?.body)).listingIds.sort(),
    [eligible.id, blocked.id].sort(),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 affected listing' }));
  assert.ok(
    screen.getByRole('button', { name: `Fix Set of for ${blocked.sku} at ${blocked.location}` }),
  );
  fireEvent.click(screen.getByRole('button', { name: /Review ready drafts/ }));
  const review = within(await screen.findByRole('dialog', { name: 'Review proposed stock' }));
  assert.ok(review.getByText(eligible.sku));
  assert.equal(review.queryByText(blocked.sku), null);
  assert.equal(review.queryByText(unselected.sku), null);
  const saved = workspace.store.read();
  assert.deepEqual(
    saved.proposals.map((draft) => [draft.listingId, draft.quantity]),
    [[eligible.id, 0]],
  );
  assert.ok(saved.listings.every((listing) => !listing.paused));
});

test('mixed stock reviews the difference, an unknown observation and an explicit zero pause', async (t) => {
  await using workspace = await openStockInventory(t, [0, 3, null, 0]);
  const { listings, requests } = workspace;
  const [matched, different, unknown, manual] = listings;
  fireEvent.click(await screen.findByRole('button', { name: 'Calculate' }));
  await screen.findAllByText('Matches the last Flipkart check');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select ' + manual.sku }));
  fireEvent.click(screen.getByRole('button', { name: /Set to zero/ }));
  await screen.findByText(/Zero-stock drafts saved/);
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  const unknownRow = within(
    screen.getByRole('checkbox', { name: 'Select ' + unknown.sku }).closest('tr')!,
  );
  assert.ok(unknownRow.getByText('Publish will check Flipkart stock'));
  fireEvent.click(screen.getByRole('button', { name: /Review (changes|ready drafts)/ }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Review proposed stock' }));
  assert.equal(dialog.queryByText(matched.sku), null);
  for (const listing of [different, unknown, manual]) assert.ok(dialog.getByText(listing.sku));
  assert.ok(dialog.getByText('Pause Tally sync'));
  const reviewCalls = requests.mock.calls.filter((call) => call.arguments[0] === '/api/review');
  assert.equal(reviewCalls.length, 1);
  const body = JSON.parse(String(reviewCalls[0].arguments[1]?.body));
  assert.deepEqual(body.listingIds.sort(), [different.id, unknown.id, manual.id].sort());
  fireEvent.click(dialog.getByRole('button', { name: /^Publish \d eligible listings/ }));
  const results = within(await findPublicationResults());
  assert.equal(results.queryByText(matched.sku), null);
  assert.ok(results.getByText('Pause Tally sync'));
  fireEvent.click(results.getByRole('button', { name: 'Back to inventory' }));
  const manualRow = within(
    screen.getByRole('checkbox', { name: 'Select ' + manual.sku }).closest('tr')!,
  );
  assert.ok(manualRow.getByRole('button', { name: /Resume sync/ }));
});

test('confirming a first stock source keeps the pickup paused after a blocked bulk resume', async (t) => {
  await using workspace = await openStockInventory(t, [3, 3], (state) => {
    const [first, second] = state.listings;
    first.paused = true;
    // The same listing reports one package at both pickups. The billing mapping saved two.
    Object.assign(second, {
      sku: first.sku,
      location: 'Second pickup',
      paused: true,
      packSource: 'packages',
      sourceScope: null,
      skuMappingId: 'sample-' + first.id,
      packConfirmedAt: new Date().toISOString(),
    });
  });
  const [other, pickup] = workspace.listings;
  fireEvent.click(await screen.findByLabelText('Select all filtered listings'));
  fireEvent.click(screen.getByRole('button', { name: 'Resume sync' }));
  await screen.findByText(/1 draft ready.*1 listing needs Set of confirmation/);
  fireEvent.click(screen.getByRole('button', { name: 'Set up stock sync' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Set up stock sync' }));
  assert.ok(dialog.getByText(/Reported package count changed from 2 to 1/));
  fireEvent.click(dialog.getByRole('radio', { name: 'Keep this listing paused' }));
  fireEvent.click(dialog.getByRole('checkbox', { name: /I confirm the item and Set of/ }));
  fireEvent.click(dialog.getByRole('button', { name: 'Save and recheck stock' }));
  await waitFor(() => assert.ok(!screen.queryByRole('dialog'), 'Stock setup should close.'));
  const state = workspace.store.read();
  const saved = state.listings.find((row) => row.id === pickup.id)!;
  assert.equal(saved.sourceScope, 'company');
  assert.equal(saved.packSize, 1);
  assert.equal(saved.paused, true);
  assert.deepEqual(
    state.proposals.filter((row) => row.resumeOnPublish).map((row) => row.listingId),
    [other.id],
  );
  assert.ok(screen.queryByText('1 draft ready'));
});

test('Calculate skips paused drafts, bulk Resume sync uses selected pauses, and only Publish resumes', async (t) => {
  await using workspace = await openStockInventory(t, [3, 2, 2, 2, 10], (state) => {
    state.items[0].physical = 12;
    state.items[0].keepBackUnits = 2;
    state.listings.forEach((listing) => {
      listing.tyreFloor = false;
    });
    state.listings[1].paused = true;
    state.listings[4].paused = true;
  });
  const { listings, store, requests } = workspace;
  const [discarded, outside, , , paused] = listings;
  const bulkResume = await screen.findByRole<HTMLButtonElement>('button', { name: 'Resume sync' });
  assert.ok(bulkResume.disabled);
  fireEvent.click(screen.getByLabelText('Select all filtered listings'));
  fireEvent.click(screen.getByRole('button', { name: /Set to zero/ }));
  await screen.findByText(/Zero-stock drafts saved/);
  assert.ok(store.read().proposals.every((draft) => draft.edited && draft.quantity === 0));
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  fireEvent.change(screen.getByLabelText('Filter by pack size'), { target: { value: '1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Calculate' }));
  await screen.findByText(/1 paused listing skipped/);
  const pausedDraft = () => store.read().proposals.find((draft) => draft.listingId === paused.id);
  assert.equal(pausedDraft()?.quantity, 0);
  assert.equal(pausedDraft()?.edited, true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select ' + discarded.sku }));
  assert.ok(bulkResume.disabled);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select ' + paused.sku }));
  fireEvent.click(bulkResume);
  await screen.findByText('Publishing resumes Tally sync');
  const resumeDraft = pausedDraft();
  assert.ok(resumeDraft?.resumeOnPublish);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select ' + discarded.sku }));
  fireEvent.click(screen.getByRole('button', { name: 'Calculate' }));
  await screen.findByText('1 paused listing skipped');
  assert.deepEqual(pausedDraft(), resumeDraft);
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  for (const listing of [discarded, paused])
    assert.equal(
      screen.getByLabelText<HTMLInputElement>('Proposed stock for ' + listing.sku).value,
      '10',
    );
  const calculated = store.read();
  assert.ok(calculated.listings.find((row) => row.id === paused.id)?.paused);
  const outsideDraft = calculated.proposals.find((draft) => draft.listingId === outside.id);
  assert.equal(outsideDraft?.quantity, 0);
  assert.equal(outsideDraft?.edited, true);
  assert.equal(outsideDraft?.resumeOnPublish, undefined);
  fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
  const review = within(await screen.findByRole('dialog', { name: 'Review proposed stock' }));
  assert.ok(review.getByText('Resume Tally sync'));
  assert.ok(review.getByRole('button', { name: 'Publish 2 eligible listings' }));
  fireEvent.click(
    review.getByRole('button', {
      name: 'Discard proposal for ' + discarded.sku + ' at ' + discarded.location,
    }),
  );
  await review.findByRole('button', { name: 'Publish 1 eligible listing' });
  assert.equal(review.queryByText(discarded.sku), null);
  const trimmed = store.read();
  assert.equal(
    trimmed.proposals.some((draft) => draft.listingId === discarded.id),
    false,
  );
  assert.ok(trimmed.listings.find((row) => row.id === paused.id)?.paused);
  fireEvent.click(review.getByRole('button', { name: 'Publish 1 eligible listing' }));
  const results = within(await findPublicationResults());
  assert.ok(results.getByText(paused.sku));
  assert.equal(results.queryByText(discarded.sku), null);
  assert.equal(store.read().listings.find((row) => row.id === paused.id)?.paused, false);
  assert.equal(store.read().listings.find((row) => row.id === discarded.id)?.observed, 3);
  const sent = (path: string) =>
    JSON.parse(
      String(requests.mock.calls.find((call) => call.arguments[0] === path)?.arguments[1]?.body),
    );
  assert.deepEqual(sent('/api/calculate').listingIds.sort(), [discarded.id, paused.id].sort());
  assert.deepEqual(sent('/api/pause'), {
    companyId: 'demo-a',
    listingIds: [paused.id],
    paused: false,
  });
  assert.notEqual(sent('/api/review/discard').reviewId, sent('/api/publish').reviewId);
  fireEvent.click(results.getByRole('button', { name: 'Back to inventory' }));
  fireEvent.change(screen.getByLabelText('Filter by pack size'), { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
  const last = within(await screen.findByRole('dialog', { name: 'Review proposed stock' }));
  fireEvent.click(last.getByRole('button', { name: /Discard proposal/ }));
  await last.findByText(/No proposals left in this review/);
  assert.equal(last.queryByRole('button', { name: /Publish/ }), null);
  fireEvent.click(last.getByRole('button', { name: 'Back to inventory' }));
  assert.equal(
    screen.getByLabelText<HTMLInputElement>('Proposed stock for ' + outside.sku).value,
    '',
  );
  assert.deepEqual(
    store
      .read()
      .proposals.map((draft) => draft.listingId)
      .sort(),
    [listings[2].id, listings[3].id].sort(),
  );
});

test('a background stock change removes a stale draft from the ready count', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  await using workspace = await openStockInventory(t, [3]);
  fireEvent.click(await screen.findByRole('button', { name: 'Calculate' }));
  await screen.findByText('1 draft ready');
  workspace.store.update((state) => {
    state.items[0].physical = 8;
    state.items[0].version++;
  });
  await act(async () => t.mock.timers.tick(15_000));
  await screen.findByText('0 drafts ready · 1 listing needs attention');
  assert.ok(screen.getByText(/The saved draft is out of date/));
  fireEvent.click(screen.getByRole('button', { name: /Show saved proposals, 1\. 1 blocked/ }));
  // Switching scope removes the transient Calculate result, not the saved block.
  assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: /Review changes/ }).disabled);
});

test('Calculate groups blocked listings by reason and keeps their saved drafts out of Review', async (t) => {
  await using workspace = await openStockInventory(t, [3, 3, 3, 3, 3]);
  const { listings, store } = workspace;
  fireEvent.click(await screen.findByLabelText('Select all filtered listings'));
  fireEvent.click(screen.getByRole('button', { name: /Set to zero/ }));
  await screen.findByText(/Zero-stock drafts saved/);
  assert.ok(!screen.getByRole<HTMLButtonElement>('button', { name: /Review changes/ }).disabled);
  store.update((state) => {
    for (const row of state.listings.slice(0, 4)) row.orderProposalPending = true;
    state.listings[4].verified = false;
  });

  fireEvent.click(screen.getByRole('button', { name: 'Calculate' }));
  const results = within(await screen.findByRole('region', { name: 'Calculation results' }));
  const setOfReason = 'Verify the mapping and pack size first.';
  assert.ok(results.getByText('0 drafts ready · 5 listings need attention'));
  assert.ok(screen.getByRole('button', { name: /Show saved proposals, 5\. 5 blocked/ }));
  assert.ok(results.getByText(startTrackingMessage));
  assert.ok(results.getByText(setOfReason));
  for (const listing of listings) assert.ok(!results.queryByText(new RegExp(listing.sku)));
  assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: /Review changes/ }).disabled);
  assert.ok(results.getByRole('button', { name: 'Show 1 affected listing' }));

  fireEvent.click(results.getByRole('button', { name: 'Show 4 affected listings' }));
  assert.ok(results.getByText(startTrackingMessage));
  for (const listing of listings.slice(0, 4)) {
    assert.ok(results.getByText(new RegExp(listing.sku)));
  }
  assert.ok(!results.queryByText(new RegExp(listings[4].sku)));
  fireEvent.click(results.getByRole('button', { name: 'Hide 4 affected listings' }));
  assert.ok(results.getByRole('button', { name: 'Show 4 affected listings' }));
  for (const listing of listings) assert.ok(!results.queryByText(new RegExp(listing.sku)));
  assert.ok(results.getByText(startTrackingMessage));
  assert.ok(results.getByText(setOfReason));
  assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: /Review changes/ }).disabled);
});

test('a mixed calculation links to the affected Set of and reviews only the ready draft', async (t) => {
  const state = initialState('demo', 'unused');
  state.listings = state.listings.filter((l) => ['listing-1', 'listing-2'].includes(l.id));
  const [ready, blocked] = state.listings;
  ready.observed = 3;
  blocked.observed = 3;
  blocked.verified = false;
  const draft = {
    listingId: ready.id,
    quantity: 5,
    calculated: 5,
    edited: false,
    itemVersion: 1,
    listingVersion: 1,
    ruleVersion: 'flipkart-tyres-v1',
    createdAt: new Date().toISOString(),
    stale: false,
  };
  // The failed row still has an older draft. It must stay out of the ready review.
  state.proposals = [{ ...draft, listingId: blocked.id }];
  const reviews: string[][] = [];
  const recheck = pendingResponse();
  let rechecks = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      const path = String(input);
      if (path === '/api/state') return response(state);
      if (path === '/api/mappings') {
        assert.equal(JSON.parse(String(options?.body)).listingId, blocked.id);
        blocked.verified = true;
        return response(state);
      }
      if (path === '/api/calculate' && blocked.verified) {
        assert.deepEqual(JSON.parse(String(options?.body)).listingIds, [blocked.id]);
        rechecks++;
        return recheck.promise;
      }
      if (path === '/api/calculate')
        return response({
          ...state,
          proposals: [...state.proposals, draft],
          calculation: [
            { listingId: ready.id, status: 'ready' },
            {
              listingId: blocked.id,
              status: 'blocked',
              reason: 'Confirm the pack size.',
              fix: 'pack',
            },
          ],
        });
      if (path === '/api/review') {
        const ids: string[] = JSON.parse(String(options?.body)).listingIds;
        reviews.push(ids);
        return response({
          id: 'ready-review',
          companyId: 'demo-a',
          createdAt: draft.createdAt,
          rows: ids.map((listingId) => ({
            listingId,
            sku: listingId,
            account: 'Sample seller',
            location: 'Sample warehouse',
            quantity: 5,
            observed: 3,
            policy: 'Auto',
            stale: false,
            problem: null,
          })),
          publishingEnabled: true,
        });
      }
      if (path === '/api/publish') {
        return response({
          rows: [
            {
              listingId: ready.id,
              sku: ready.sku,
              status: 'unchanged',
              message: 'Stock already matches.',
            },
          ],
        });
      }
      return response({ error: 'Unexpected request' }, 404);
    },
  );
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Calculate' }));
  await screen.findByText('1 draft ready · 1 listing needs Set of confirmation');
  assert.ok(screen.getByText('Confirm the pack size.'));
  assert.equal(screen.queryByRole('button', { name: /Fix Set of for/ }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 affected listing' }));
  fireEvent.click(screen.getByRole('button', { name: /Fix Set of for/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Edit Set of' });
  assert.ok(within(dialog).getByText(blocked.sku));
  fireEvent.click(within(dialog).getByRole('button', { name: /Cancel/i }));
  fireEvent.click(screen.getByRole('button', { name: 'Hide 1 affected listing' }));
  fireEvent.click(screen.getByRole('button', { name: /Review ready drafts/ }));
  await screen.findByRole('dialog', { name: 'Review proposed stock' });
  assert.deepEqual(reviews, [[ready.id]]);
  fireEvent.click(screen.getByRole('button', { name: 'Publish 1 eligible listing' }));
  await findPublicationResults();
  fireEvent.click(screen.getByRole('button', { name: 'Back to inventory' }));
  await screen.findByText('0 drafts ready · 1 listing needs Set of confirmation');
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 affected listing' }));
  fireEvent.click(screen.getByRole('button', { name: /Fix Set of for/ }));
  const repair = await screen.findByRole('dialog', { name: 'Edit Set of' });
  fireEvent.click(within(repair).getByRole('checkbox', { name: /I confirm the item/ }));
  await act(async () =>
    fireEvent.click(within(repair).getByRole('button', { name: 'Save Set of' })),
  );
  assert.equal(rechecks, 1);
  const calculate = screen.getByRole<HTMLButtonElement>('button', { name: 'Calculate' });
  assert.equal(calculate.disabled, true);
  assert.equal(calculate.querySelector('.spin'), null);
  await act(async () =>
    recheck.resolve(
      response({
        ...state,
        proposals: [{ ...draft, listingId: blocked.id }],
        calculation: [{ listingId: blocked.id, status: 'ready' }],
      }),
    ),
  );
  await screen.findByText('1 draft ready');
  assert.equal(screen.queryByRole('button', { name: /Fix Set of for/ }), null);
  fireEvent.click(screen.getByRole('button', { name: /Review changes/ }));
  await screen.findByRole('dialog', { name: 'Review proposed stock' });
  assert.deepEqual(reviews, [[ready.id], [blocked.id]]);
});

test('a filtered quantity edit blocks review until saved and stays separate from observed stock', async (t) => {
  let state = initialState('demo', 'unused');
  const preparedAt = new Date().toISOString();
  const submittedScopes: string[][] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      const path = String(input);
      if (path === '/api/state') return response(state);
      const body = JSON.parse(String(options?.body)) as {
        companyId: string;
        listingIds?: string[];
        listingId?: string;
        quantity?: number;
      };
      assert.equal(body.companyId, 'demo-a');
      if (path === '/api/calculate') {
        submittedScopes.push(body.listingIds!);
        state = {
          ...state,
          proposals: [
            {
              listingId: 'listing-2',
              quantity: 5,
              calculated: 5,
              edited: false,
              itemVersion: 1,
              listingVersion: 1,
              ruleVersion: 'flipkart-tyres-v1',
              createdAt: preparedAt,
              stale: false,
            },
          ],
        };
        return response({ ...state, calculation: [{ listingId: 'listing-2', status: 'ready' }] });
      }
      if (path === '/api/inventory/refresh') {
        state = {
          ...state,
          proposals: state.proposals.map((draft) => ({
            ...draft,
            quantity: 3,
            calculated: 3,
            itemVersion: draft.itemVersion + 1,
            createdAt: '2026-11-23T10:00:00.000Z',
          })),
        };
        return response({
          ...state,
          refresh: { partial: false, message: 'Stock and listings refreshed.' },
        });
      }
      if (path === '/api/proposals') {
        assert.equal(body.listingId, 'listing-2');
        assert.equal(body.quantity, 1);
        state = {
          ...state,
          proposals: [
            {
              ...state.proposals[0],
              quantity: 1,
              edited: true,
              createdAt: new Date(Date.now() + 1000).toISOString(),
            },
          ],
        };
        return response(state);
      }
      return response({ error: 'Unexpected request in this scenario.' }, 501);
    },
  );

  render(<App />);
  await screen.findByRole('heading', { name: 'Inventory' });
  fireEvent.change(screen.getByLabelText('Filter by brand'), { target: { value: 'CEAT' } });
  fireEvent.change(screen.getByLabelText('Filter by pack size'), { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Calculate' }));
  await waitFor(() =>
    assert.equal(
      (screen.getByLabelText('Proposed stock for SAMPLE-CEAT-2-2') as HTMLInputElement).value,
      '5',
    ),
  );

  fireEvent.change(screen.getByLabelText('Proposed stock for SAMPLE-CEAT-2-2'), {
    target: { value: '1' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
  await screen.findByText('Stock and listings refreshed.');
  assert.equal(
    (screen.getByLabelText('Proposed stock for SAMPLE-CEAT-2-2') as HTMLInputElement).value,
    '1',
  );
  assert.equal(
    (screen.getByRole('button', { name: /Review changes/ }) as HTMLButtonElement).disabled,
    true,
  );
  assert.equal(
    (screen.getByRole('button', { name: 'Calculate' }) as HTMLButtonElement).disabled,
    true,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save draft quantity for SAMPLE-CEAT-2-2' }));
  await screen.findByText('Publishing pauses Tally sync');
  await waitFor(() =>
    assert.equal(
      (screen.getByRole('button', { name: /Review changes/ }) as HTMLButtonElement).disabled,
      false,
    ),
  );
  assert.equal(state.listings.find((listing) => listing.id === 'listing-2')?.observed, 5);
  assert.equal(state.listings.find((listing) => listing.id === 'listing-2')?.policy, 'auto');

  fireEvent.click(screen.getByRole('button', { name: 'Calculate' }));
  await waitFor(() => assert.equal(submittedScopes.length, 2));
  assert.deepEqual(submittedScopes, [['listing-2'], ['listing-2']]);
  await waitFor(() =>
    assert.equal(
      (screen.getByLabelText('Proposed stock for SAMPLE-CEAT-2-2') as HTMLInputElement).value,
      '5',
    ),
  );
});

test('switching company clears inventory selection and filters without combining stock', async (t) => {
  const state: Snapshot = initialState('demo', 'unused');
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);
  await screen.findByRole('heading', { name: 'Inventory' });
  fireEvent.click(screen.getByLabelText('Select SAMPLE-CEAT-2-2'));
  fireEvent.change(screen.getByLabelText('Filter by brand'), { target: { value: 'MRF' } });
  fireEvent.change(screen.getByLabelText('Tally company'), { target: { value: 'demo-b' } });

  assert.equal((screen.getByLabelText('Filter by brand') as HTMLSelectElement).value, '');
  assert.ok(screen.getByText('SAMPLE-BRANCH-1'));
  assert.equal(screen.queryByText('SAMPLE-CEAT-2-2'), null);
  assert.equal(screen.queryByLabelText('Select SAMPLE-CEAT-2-2'), null);
  assert.match(screen.getByText('1 filtered listing').textContent ?? '', /1 filtered listing/);
});

test('an unsaved edit survives collapse, changing filters and a stock change that removes the row from Low stock', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const state = initialState('demo', 'unused');
  const listing = state.listings[0];
  listing.paused = true;
  listing.observed = 2;
  state.proposals = [
    {
      listingId: listing.id,
      calculated: 5,
      quantity: 5,
      edited: false,
      stale: false,
      itemVersion: state.items[0].version,
      listingVersion: listing.version,
      createdAt: new Date().toISOString(),
      ruleVersion: 'complete-packs-v1',
    },
  ];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, '/api/state');
    return response(state);
  });
  let discard = false;
  const confirmation = t.mock.method(window, 'confirm', () => discard);
  render(<App />);
  const item = state.items[0];
  const label = 'Proposed stock for ' + listing.sku;
  const input = () => screen.getByRole('spinbutton', { name: label }) as HTMLInputElement;
  fireEvent.click(await screen.findByRole('button', { name: /Show low physical stock/ }));
  const menu = screen.getByLabelText('Actions for ' + listing.sku);
  fireEvent.click(menu);
  const reviewButton = within(menu.closest('details')!).getByRole('button', {
    name: 'Review proposal',
  }) as HTMLButtonElement;
  assert.equal(reviewButton.disabled, false);
  fireEvent.change(input(), { target: { value: '3' } });
  assert.equal(reviewButton.disabled, true);
  fireEvent.click(screen.getByRole('button', { name: 'Collapse ' + item.name }));
  assert.equal(screen.queryByRole('spinbutton', { name: label }), null);
  assert.ok(screen.getByRole('button', { name: 'Show unsaved edits' }));
  fireEvent.click(screen.getByRole('button', { name: 'Expand ' + item.name }));
  assert.equal(input().value, '3');
  listing.paused = false; // Another dashboard resumed this listing during polling.
  item.physical = 12;
  await act(async () => t.mock.timers.tick(15_000));
  assert.equal(screen.queryByRole('spinbutton', { name: label }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Show unsaved edits' }));
  assert.equal(input().value, '3');
  assert.equal(document.activeElement, input());
  fireEvent.change(screen.getByRole('textbox', { name: 'Search stock items and listings' }), {
    target: { value: 'missing tyre' },
  });
  assert.ok(screen.getByText('No matching items'));
  assert.equal(screen.queryByRole('spinbutton', { name: label }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Show unsaved edits' }));
  assert.equal(input().value, '3');
  assert.equal(document.activeElement, input());
  const company = screen.getByLabelText('Tally company') as HTMLSelectElement;
  fireEvent.change(company, { target: { value: 'demo-b' } });
  assert.equal(company.value, 'demo-a');
  assert.equal(input().value, '3');
  discard = true;
  fireEvent.change(company, { target: { value: 'demo-b' } });
  assert.equal(company.value, 'demo-b');
  fireEvent.change(company, { target: { value: 'demo-a' } });
  assert.equal(input().value, '5');
  assert.equal(confirmation.mock.callCount(), 2);
});

test('a pending Inventory review stays with the screen and seller that requested it', async (t) => {
  const state = initialState('demo', 'unused');
  const listing = state.listings[0];
  state.accounts.push({ ...state.accounts[0], id: 'other-seller', name: 'Other seller' });
  state.proposals = [
    {
      listingId: listing.id,
      quantity: 3,
      calculated: 3,
      itemVersion: 1,
      listingVersion: 1,
      ruleVersion: 'complete-packs-v1',
      createdAt: new Date().toISOString(),
      stale: false,
      edited: false,
    },
  ];
  let finish!: (response: Response) => void;
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/state') return response(state);
    assert.equal(url, '/api/review');
    assert.deepEqual(JSON.parse(String(options?.body)).listingIds, [listing.id]);
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  });
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart ' + state.accounts[0].name }));
  const prepare = await screen.findByRole('button', { name: /Review changes/ });
  fireEvent.click(prepare);
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  await act(async () =>
    finish(response({ id: 'review', companyId: 'demo-a', rows: [], publishingEnabled: true })),
  );
  assert.equal(document.querySelector('dialog[open]'), null);
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  const dialog = screen.getByRole('dialog', { name: 'Review proposed stock' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }));
  fireEvent.click(prepare);
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart Other seller' }));
  await act(async () =>
    finish(
      response({ id: 'old-seller-review', companyId: 'demo-a', rows: [], publishingEnabled: true }),
    ),
  );
  assert.equal(document.querySelector('dialog[open]'), null);
  assert.equal(screen.getByLabelText<HTMLInputElement>('Seller account').value, 'Other seller');
});

test('unmapped Odoo listings use the shared picker and keep the paused choice after failed verification', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items[0];
  const host = 'catalogue.odoo.com';
  const companyId = item.companyId;
  state.accounts = [];
  state.shops = [{ host, companyId }];
  const product = {
    id: 14,
    variant: 37,
    name: item.name,
    reference: 'TYRE',
    unit: 1,
    published: true,
    canPublish: true,
    quantity: 2,
    edited: 'v2',
    url: '',
  };
  const shop: ShopDashboard = {
    connected: true,
    demo: true,
    syncQuantity: true,
    host,
    companyId,
    enabled: true,
    history: [],
    rows: [
      {
        product,
        action: 'Link',
        reason: '',
        physical: null,
        kept: 0,
        flipkart: null,
        web: 0,
        available: null,
        lines: [],
      },
    ],
  };
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/odoo/link') {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.keepPaused, true);
      assert.equal(body.itemId, item.id);
      assert.equal(body.id, 14);
      assert.equal(body.packSize, 4);
      assert.equal(body.tyreFloor, false);
      assert.equal(body.tyreAdvertise100, true);
      if (++attempts === 1) return response({ error: 'Odoo unavailable' }, 409);
    }
    return response(url.startsWith('/api/odoo/') ? shop : state);
  });
  render(<App />);
  const unmapped = await screen.findByRole('button', { name: 'Unmapped listings (1)' });
  assert.ok(!screen.queryAllByText('Confirm starting stock in Order matching.').length);
  assert.ok(screen.getAllByText('Map a listing to check its orders.').length);
  fireEvent.click(unmapped);
  const dialog = within(screen.getByRole('dialog', { name: 'Unmapped listings' }));
  const listing = dialog.getByRole('combobox', { name: 'Listing' });
  fireEvent.change(listing, { target: { value: '145/70R12' } });
  fireEvent.click(dialog.getByRole('option', { name: /TYRE/ }));
  const stock = dialog.getByRole('combobox', { name: 'Tally stock item' });
  fireEvent.change(stock, { target: { value: item.externalId } });
  fireEvent.click(dialog.getByRole('option', { name: /CEAT/ }));
  fireEvent.change(dialog.getByLabelText('Tally units per sale'), { target: { value: '4' } });
  const advertise = dialog.getByRole<HTMLInputElement>('checkbox', {
    name: /Advertise 100 on Odoo/,
  });
  assert.ok(dialog.getByText(/Set of 4, 20 available tyres make 5 complete sets/));
  assert.equal(dialog.queryByText(/sales allowance|Flipkart/), null);
  fireEvent.click(advertise);
  const checked = dialog.getByRole<HTMLInputElement>('checkbox', { name: /I confirm the item/ });
  fireEvent.click(checked);
  const pause = dialog.getByRole<HTMLInputElement>('checkbox', {
    name: 'Keep this listing paused',
  });
  fireEvent.click(pause);
  assert.equal(checked.checked, false);
  fireEvent.click(checked);
  const save = dialog.getByRole<HTMLButtonElement>('button', { name: 'Save mapping' });
  fireEvent.click(save);
  await dialog.findByText('Odoo unavailable');
  await waitFor(() => assert.ok(!save.disabled));
  assert.ok(pause.checked);
  assert.ok(advertise.checked);
  fireEvent.click(save);
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
  assert.equal(attempts, 2);
});

test('Odoo review opens only the selected row and keeps automation off, blocked proposals allow discard', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items[0];
  const host = 'shop.odoo.com';
  const companyId = item.companyId;
  state.accounts = [];
  state.shops = [{ host, companyId }];
  const shop: ShopDashboard = {
    connected: true,
    demo: true,
    syncQuantity: true,
    host,
    companyId,
    enabled: false,
    history: [],
    rows: [1, 2].map((id) => {
      const product = {
        id,
        variant: id,
        name: 'Tyre ' + id,
        reference: 'ABC' + id,
        unit: 1,
        published: true,
        canPublish: true,
        quantity: 1,
        edited: 'v1',
        url: '',
      };
      return {
        product,
        action: 'Update',
        reason: '',
        physical: 4,
        kept: 0,
        flipkart: 0,
        web: 0,
        available: 4,
        lines: [],
        draftProblem: id === 2 ? 'Stock changed. Calculate again.' : undefined,
        link: {
          itemId: item.id,
          itemName: item.name,
          unit: item.unit,
          packSize: 1,
          product,
          paused: false,
          hidden: false,
          draft: {
            kind: 'calculate',
            id: 'draft-' + id,
            paused: false,
            edited: 'v1',
            packSize: 1,
            available: id === 2 ? 9 : 4,
            quantity: id === 2 ? 9 : 5,
          },
        },
      };
    }),
  };
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/odoo/') && url !== '/api/odoo/status') {
      requests.push(url);
      assert.deepEqual(JSON.parse(String(init?.body)).tokens, ['draft-1']);
      if (requests.length === 1)
        return response({ ...shop, heldDrafts: { 'draft-1': 'Could not verify website orders.' } });
    }
    return response(url.startsWith('/api/odoo/') ? shop : state);
  });
  render(<App />);
  await screen.findByText('1 blocked - 1 awaiting review');
  const open = (id: number) => {
    const menu = screen.getByLabelText('Actions for ABC' + id + ' - #' + id);
    fireEvent.click(menu);
    fireEvent.click(within(menu.parentElement!).getByText('Review proposal'));
    return within(screen.getByRole('dialog', { name: 'Review changes' }));
  };
  const blocked = open(2);
  assert.ok(blocked.getByRole<HTMLButtonElement>('button', { name: 'Publish' }).disabled);
  assert.ok(!blocked.getByRole<HTMLButtonElement>('button', { name: 'Discard' }).disabled);
  fireEvent.click(blocked.getByRole('button', { name: 'Cancel' }));
  const review = open(1);
  assert.ok(review.getByText(/Automatic updates will stay off/));
  assert.ok(review.getByText(/Calculated from 4 complete sets. Proposed quantity on Odoo is 5/));
  assert.equal(review.queryByText('Tyre 2'), null);
  fireEvent.click(review.getByRole('checkbox'));
  fireEvent.click(review.getByRole('button', { name: 'Publish' }));
  await review.findByText('Could not verify website orders.');
  assert.equal(review.getByRole<HTMLInputElement>('checkbox').checked, false);
  fireEvent.click(review.getByRole('checkbox'));
  fireEvent.click(review.getByRole('button', { name: 'Publish' }));
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
  assert.deepEqual(requests, ['/api/odoo/publish', '/api/odoo/publish']);
});
