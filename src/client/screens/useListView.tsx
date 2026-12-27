import { useState } from 'react';
import { ColumnPicker, SortButton, type Direction } from './TableControls.js';

export interface ListColumn<Row> {
  id: string;
  label: string;
  value: (row: Row) => string | number | null | undefined;
  first?: Direction;
  ascending?: string;
  descending?: string;
}

interface Preferences {
  hidden: string[];
  column: string;
  direction: Direction;
}

const text = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function compareRows<Row>(field: ListColumn<Row>, direction: Direction, a: Row, b: Row) {
  const left = field.value(a);
  const right = field.value(b);
  if (left == null || right == null) return Number(left == null) - Number(right == null);
  const diff =
    typeof left === 'number' && typeof right === 'number'
      ? left - right
      : text.compare(String(left), String(right));
  return direction === 'ascending' ? diff : -diff;
}

// The first column identifies the entry and always stays visible.
export function useListView<Row>(
  key: string,
  label: string,
  columns: ListColumn<Row>[],
  defaultColumn: string,
) {
  const optional = columns.slice(1);
  function initialSort(hidden: string[]): Preferences {
    const field =
      columns.find((c) => c.id === defaultColumn && !hidden.includes(c.id)) ?? columns[0];
    return { hidden, column: field.id, direction: field.first ?? 'ascending' };
  }
  const [preferences, setPreferences] = useState<Preferences>(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      const hidden = optional
        .map((c) => c.id)
        .filter((id) => Array.isArray(saved?.hidden) && saved.hidden.includes(id));
      if (
        columns.some((c) => c.id === saved?.column) &&
        !hidden.includes(saved.column) &&
        (saved.direction === 'ascending' || saved.direction === 'descending')
      )
        return { hidden, column: saved.column, direction: saved.direction };
      return initialSort(hidden);
    } catch {
      return initialSort([]);
    }
  });
  function change(next: Preferences) {
    setPreferences(next);
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Preferences still apply for this visit when storage is unavailable.
    }
  }
  const { hidden, column, direction } = preferences;
  const visible = columns.filter((c) => !hidden.includes(c.id));
  const field = visible.find((c) => c.id === column)!;
  function toggle(id: string) {
    const next = hidden.includes(id) ? hidden.filter((key) => key !== id) : [...hidden, id];
    change(id === column ? initialSort(next) : { ...preferences, hidden: next });
  }
  const choices = visible.flatMap((c) => {
    const first = c.first ?? 'ascending';
    const directions: Direction[] = [first, first === 'ascending' ? 'descending' : 'ascending'];
    return directions.map((dir, index) => ({
      column: c.id,
      direction: dir,
      id: index === 0 ? c.id : c.id + '-reverse',
      label: c[dir] ?? c.label + (dir === 'ascending' ? ' A–Z' : ' Z–A'),
    }));
  });
  const controls = (
    <div className="stock-view-controls list-view-controls">
      <select
        aria-label="Sort by"
        value={choices.find((item) => item.column === column && item.direction === direction)?.id}
        onChange={(event) => {
          const item = choices[event.currentTarget.selectedIndex];
          change({ hidden, column: item.column, direction: item.direction });
        }}
      >
        {choices.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </select>
      <ColumnPicker
        label={label}
        columns={optional}
        hidden={hidden}
        onToggle={toggle}
        onReset={() => change(initialSort([]))}
      />
    </div>
  );
  function heading(c: ListColumn<Row>) {
    return (
      <SortButton
        key={c.id}
        label={c.label}
        current={field === c ? direction : undefined}
        first={c.first}
        onSort={(next) => change({ column: c.id, direction: next, hidden })}
      />
    );
  }
  return { field, direction, visible, hidden, heading, controls };
}
