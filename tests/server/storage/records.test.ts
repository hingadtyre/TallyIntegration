import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import test from 'node:test';
import { readSnapshot, readStock } from '../../../src/server/storage/records.js';
import { queryFile, storageFixture } from '../../support/server-fixture.js';

test('stock and activity keep distinct values, optional fields and saved order', (t) => {
  const f = storageFixture(t);
  const store = f.open();
  const expected = store.update((state) => {
    const [first, second, third] = state.items;
    Object.assign(first, {
      physical: 17,
      version: 9,
      lowStockThreshold: 5,
      keepBackUnits: 3,
      keepBackPreviousUnit: 'Pair',
    });
    second.physical = null;
    second.observedAt = null;
    second.keepBackUnits = 2;
    second.keepBackPreviousUnit = '';
    third.physical = 0;
    const event = {
      at: '2026-01-01T00:00:00Z',
      operation: 'refresh',
      level: 'info' as const,
      message: 'Stock refreshed',
    };
    const companyId = first.companyId;
    const listingId = state.listings[0].id;
    state.activity = [
      { ...event, id: 'z', companyId, listingId },
      { ...event, id: 'b', companyId },
      { ...event, id: 'c', listingId },
      { ...event, id: 'a', message: '' },
    ];
    return state;
  });

  const arrays = t.mock.method(StatementSync.prototype, 'setReturnArrays');
  assert.deepEqual(store.read(), expected);
  assert.equal(arrays.mock.callCount(), 2);
  assert.deepEqual(store.readStockWithoutActivity().items, expected.items);
  assert.equal(arrays.mock.callCount(), 3);

  // Both swapped pairs still satisfy the field types. Only the named read is safe.
  queryFile(f.file, (db) => {
    const prepare = db.prepare.bind(db);
    t.mock.method(db, 'prepare', (sql: string) =>
      prepare(
        sql
          .replace(
            'physical, observed_at AS observedAt, version',
            'version, observed_at AS observedAt, physical',
          )
          .replace('operation, message', 'message, operation'),
      ),
    );
    assert.deepEqual(readSnapshot(db), expected);
    assert.equal(arrays.mock.callCount(), 3);
  });
});

test('invalid stored timestamps still fail validation within the requested scope', (t) => {
  const f = storageFixture(t);
  f.open().update((state) => {
    state.activity = [
      {
        id: 'broken',
        at: '2026-01-01T00:00:00Z',
        operation: 'check',
        level: 'error',
        message: 'Test',
      },
    ];
  });
  queryFile(f.file, (db) => {
    const stock = readStock(db, 'all-items');
    db.exec("UPDATE activity SET at = 'invalid'");
    assert.throws(() => readSnapshot(db), /activity\[0\]\.at must be a valid timestamp/);
    assert.deepEqual(readStock(db, 'all-items'), stock);
    db.exec("UPDATE stock_items SET observed_at = 'invalid'");
    assert.throws(
      () => readStock(db, 'all-items'),
      /items\[0\]\.observedAt must be a valid timestamp/,
    );
  });
});
