import assert from 'node:assert/strict';
import test from 'node:test';
import {
  actionScope,
  inventoryGroups,
  type InventoryFilters,
  type StockSort,
} from '../../src/client/selectors.js';
import { initialState } from '../../src/server/seed.js';
const filters: InventoryFilters = {
  companyId: 'demo-a',
  accountId: 'flipkart-primary',
  query: '',
  brand: '',
  pack: '',
};
test('Inventory sorts physical and displayed availability numerically with unknowns last', () => {
  const state = initialState('demo', 'unused');
  const base = state.items.find((item) => item.id === 'item-a')!;
  state.items = [
    { ...base, name: 'C', id: 'c', physical: 2.5 },
    { ...base, name: 'B', id: 'b', physical: 2.5, keepBackUnits: 1 },
    { ...base, name: 'A', id: 'a', physical: 12 },
    { ...base, name: 'D', id: 'd', physical: -1 },
    { ...base, name: 'E', id: 'e', physical: null },
    { ...base, name: 'F', id: 'f', physical: 15, keepBackPreviousUnit: 'boxes' },
    { ...base, name: 'G', id: 'g', physical: 0 },
  ];
  state.listings = [];
  state.inventoryReservations = {
    [filters.companyId]: {
      items: {
        a: {
          physical: 10,
          units: 7,
          keepBackUnits: 2,
          itemVersion: 1,
          unit: 'tyres',
          bySeller: [],
          checkedAt: '2026-12-01T00:00:00Z',
        },
      },
      issues: {},
      blockers: { c: [{ accountId: filters.accountId, orderId: 'open', reason: 'Unverified' }] },
    },
  };
  function order(column: StockSort['column'], direction: StockSort['direction']) {
    return inventoryGroups(state, { ...filters, sort: { column, direction } })
      .map(({ item }) => item.name)
      .join('');
  }
  assert.equal(order('name', 'descending'), 'GFEDCBA');
  assert.equal(order('physical', 'descending'), 'FABCGDE');
  assert.equal(order('physical', 'ascending'), 'DGBCAFE');
  assert.equal(order('available', 'descending'), 'BADGCEF');
  assert.equal(order('available', 'ascending'), 'DGABCEF');
});
test('unmapped Tally items remain visible but cannot enlarge listing actions', () => {
  const state = initialState('demo', 'unused');
  assert.equal(inventoryGroups(state, filters).length, 4);
  assert.equal(actionScope(state, filters, []).length, 7);
  assert.ok(!actionScope(state, filters, []).includes('listing-8'));
});
test('a matching pack or SKU does not include unmatched sibling listings', () => {
  const state = initialState('demo', 'unused');
  assert.deepEqual(actionScope(state, { ...filters, brand: 'CEAT', pack: '2' }, []), ['listing-2']);
  assert.deepEqual(actionScope(state, { ...filters, query: 'SAMPLE-CEAT-3-3' }, []), ['listing-3']);
});
test('explicit selection overrides filters while remaining company scoped', () => {
  const state = initialState('demo', 'unused');
  assert.deepEqual(
    actionScope(state, { ...filters, pack: '4' }, ['listing-2', 'listing-2', 'listing-8']),
    ['listing-2'],
  );
});
test('a selection whose mapping disappeared never falls back to all filtered listings', () => {
  const state = initialState('demo', 'unused');
  state.listings = state.listings.filter((row) => row.id !== 'listing-2');
  assert.deepEqual(actionScope(state, filters, ['listing-2']), []);
});

test('search matches parent identity case-insensitively and excludes other companies', () => {
  const state = initialState('demo', 'unused');
  const groups = inventoryGroups(state, { ...filters, query: '  mIlAzE\t\tcEaT  ' });
  assert.deepEqual(
    groups.map((group) => group.item.id),
    ['item-a'],
  );
  assert.deepEqual(
    groups[0].listings.map((listing) => listing.id),
    ['listing-1', 'listing-2', 'listing-3', 'listing-4', 'listing-5'],
  );
  assert.deepEqual(inventoryGroups(state, { ...filters, query: 'no matching stock' }), []);
});

test('search matches terms across a Tally item and one mapped listing in any order', () => {
  const state = initialState('demo', 'unused');
  state.listings[1].sku = '145/70R12_X3_2_2';
  state.listings[1].title = 'Twin pack';
  for (const query of ['145/70R12 X3', '  tWiN   sample-a\tx3 145/70r12 ', '145/70R12_X3_2_2']) {
    assert.deepEqual(actionScope(state, { ...filters, query }, []), ['listing-2']);
  }
  assert.deepEqual(actionScope(state, { ...filters, query: '145/70R12-X3-2-2' }, []), []);
});

test('search cannot combine terms from different listings mapped to the same Tally item', () => {
  const state = initialState('demo', 'unused');
  const search = { ...filters, query: 'SAMPLE-CEAT-1-1 SAMPLE-CEAT-2-2' };
  assert.deepEqual(inventoryGroups(state, search), []);
  assert.deepEqual(actionScope(state, search, []), []);
});

test('seller account scope excludes another account from both filtering and explicit selection', () => {
  const state = initialState('demo', 'unused');
  state.listings.push({
    ...state.listings[0],
    id: 'other-account-listing',
    accountId: 'other-account',
  });

  assert.ok(!actionScope(state, filters, []).includes('other-account-listing'));
  assert.deepEqual(actionScope(state, filters, ['other-account-listing']), []);
  assert.deepEqual(actionScope(state, { ...filters, accountId: 'other-account' }, []), [
    'other-account-listing',
  ]);
});

test('unmapped stock is searchable but does not match a listing pack filter', () => {
  const state = initialState('demo', 'unused');
  const search = { ...filters, query: 'sample-d  sturdo' };
  const groups = inventoryGroups(state, search);
  assert.deepEqual(
    groups.map((group) => group.item.id),
    ['item-d'],
  );
  assert.deepEqual(groups[0].listings, []);
  assert.deepEqual(actionScope(state, search, []), []);
  assert.deepEqual(inventoryGroups(state, { ...search, pack: '1' }), []);
});

test('summary views narrow filtered actions while an explicit selection keeps its scope', () => {
  const state = initialState('demo', 'unused');
  const lowStock = { ...filters, view: 'low' as const };
  assert.deepEqual(
    inventoryGroups(state, lowStock).map((group) => group.item.brand),
    ['Apollo', 'CEAT'],
  );
  assert.deepEqual(actionScope(state, lowStock, []), [
    'listing-7',
    'listing-1',
    'listing-2',
    'listing-3',
    'listing-4',
    'listing-5',
  ]);
  assert.ok(
    inventoryGroups(state, { ...filters, view: 'mapped' }).every((group) => group.listings.length),
  );
  const listingId = 'listing-2';
  state.proposals = [
    {
      listingId,
      calculated: 2,
      quantity: 0,
      edited: true,
      stale: false,
      createdAt: new Date().toISOString(),
      listingVersion: 1,
      itemVersion: 1,
      ruleVersion: 'flipkart-tyres-v1',
    },
  ];
  const drafts = { ...filters, view: 'drafts' as const };
  assert.deepEqual(actionScope(state, drafts, []), [listingId]);
  assert.deepEqual(actionScope(state, { ...drafts, pack: '1' }, []), []);
  assert.deepEqual(actionScope(state, drafts, ['listing-1']), ['listing-1']);
});
