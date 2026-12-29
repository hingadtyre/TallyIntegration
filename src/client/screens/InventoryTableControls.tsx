import { useState } from 'react';
import { ColumnPicker, SortButton } from './TableControls.js';
import { defaultStockSort, type StockSort } from '../selectors.js';

const storageKey = 'stockbridge.inventory.table';
const columns = [
  { id: 'physical', label: 'Tally stock' },
  { id: 'keepBack', label: 'Keep back' },
  { id: 'available', label: 'Available' },
  { id: 'reservations', label: 'Reservations & calculation' },
  { id: 'actions', label: 'Actions' },
] as const;
type OptionalColumn = (typeof columns)[number]['id'];
type Preferences = { sort: StockSort; hidden: OptionalColumn[] };
const defaults: Preferences = { sort: defaultStockSort, hidden: [] };

const sortOptions: (StockSort & { label: string })[] = [
  { ...defaultStockSort, label: 'Stock item A–Z' },
  { column: 'name', direction: 'descending', label: 'Stock item Z–A' },
  { column: 'physical', direction: 'descending', label: 'Tally stock ↓' },
  { column: 'physical', direction: 'ascending', label: 'Tally stock ↑' },
  { column: 'available', direction: 'descending', label: 'Available ↓' },
  { column: 'available', direction: 'ascending', label: 'Available ↑' },
];

function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null');
    if (!saved) return defaults;
    const hidden = columns
      .map(({ id }) => id)
      .filter((id) => Array.isArray(saved.hidden) && saved.hidden.includes(id));
    const sort = sortOptions.find(
      ({ column, direction }) =>
        column === saved.sort?.column &&
        direction === saved.sort?.direction &&
        (column === 'name' || !hidden.includes(column)),
    );
    return {
      hidden,
      sort: sort ? { column: sort.column, direction: sort.direction } : defaultStockSort,
    };
  } catch {
    return defaults;
  }
}

export function useInventoryTable() {
  const [preferences, setPreferences] = useState(readPreferences);
  function change(next: Preferences) {
    setPreferences(next);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Sorting and column changes still work when browser storage is disabled.
    }
  }
  return { ...preferences, change };
}

type InventoryTable = ReturnType<typeof useInventoryTable>;

export function StockHeadings({ table, tallyOnly }: { table: InventoryTable; tallyOnly: boolean }) {
  const { sort, hidden, change } = table;
  function sortButton(column: StockSort['column'], label: string) {
    return (
      <SortButton
        label={label}
        current={sort.column === column ? sort.direction : undefined}
        first={column === 'name' ? 'ascending' : 'descending'}
        onSort={(direction) => change({ hidden, sort: { column, direction } })}
      />
    );
  }
  return (
    <>
      {sortButton('name', 'Stock item')}
      {columns.map(({ id, label }) =>
        hidden.includes(id) || (tallyOnly && id === 'actions') ? null : (
          <span key={id} className={id === 'actions' ? 'stock-actions-heading' : 'stock-column'}>
            {id === 'physical' || id === 'available' ? sortButton(id, label) : label}
          </span>
        ),
      )}
    </>
  );
}

export function InventoryTableControls({
  table,
  tallyOnly,
  editingKeepBack,
}: {
  table: InventoryTable;
  tallyOnly: boolean;
  editingKeepBack: boolean;
}) {
  const { sort, hidden, change } = table;
  const choices = sortOptions.filter(({ column }) => column === 'name' || !hidden.includes(column));
  return (
    <div className="stock-view-controls">
      <select
        className="mobile-stock-sort"
        aria-label="Sort stock items"
        value={choices.findIndex(
          ({ column, direction }) => column === sort.column && direction === sort.direction,
        )}
        onChange={(event) => {
          const { column, direction } = choices[event.currentTarget.selectedIndex];
          change({ hidden, sort: { column, direction } });
        }}
      >
        {choices.map(({ label }, index) => (
          <option key={label} value={index}>
            {label}
          </option>
        ))}
      </select>
      <ColumnPicker
        label="Stock item columns"
        columns={tallyOnly ? columns.filter((c) => c.id !== 'actions') : columns}
        hidden={hidden}
        locked={editingKeepBack ? 'keepBack' : undefined}
        onToggle={(id) =>
          change({
            hidden: hidden.includes(id) ? hidden.filter((key) => key !== id) : [...hidden, id],
            sort: sort.column === id ? defaultStockSort : sort,
          })
        }
        onReset={() => change(defaults)}
      >
        {editingKeepBack && (
          <small>Save or cancel Keep back edits before hiding that column.</small>
        )}
      </ColumnPicker>
    </div>
  );
}
