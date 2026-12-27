import { useId, type ReactNode } from 'react';
import { Icon } from '../components.js';

export type Direction = 'ascending' | 'descending';

export function SortButton({
  label,
  current,
  first = 'ascending',
  onSort,
}: {
  label: string;
  current?: Direction;
  first?: Direction;
  onSort: (direction: Direction) => void;
}) {
  const direction = current ? (current === 'ascending' ? 'descending' : 'ascending') : first;
  return (
    <button
      type="button"
      className="stock-sort"
      data-direction={current}
      aria-label={`${label}${current ? ', sorted ' + current : ''}. Sort ${direction}`}
      onClick={() => onSort(direction)}
    >
      {label}
      <Icon name={current ? 'arrow' : 'sort'} />
    </button>
  );
}

export function ColumnPicker<Key extends string>({
  label,
  columns,
  hidden,
  locked,
  onToggle,
  onReset,
  children,
}: {
  label: string;
  columns: readonly { id: Key; label: string }[];
  hidden: readonly Key[];
  locked?: Key;
  onToggle: (key: Key) => void;
  onReset: () => void;
  children?: ReactNode;
}) {
  const pickerId = useId();
  return (
    <>
      <button
        type="button"
        className="button secondary stock-columns-button"
        aria-label="Choose columns"
        title="Choose columns"
        popoverTarget={pickerId}
      >
        <Icon name="columns" />
        <span>Columns</span>
      </button>
      <div id={pickerId} className="stock-columns" popover="auto" role="group" aria-label={label}>
        <div className="stock-columns-title">
          Columns
          <button type="button" className="text-button" onClick={onReset}>
            Reset
          </button>
        </div>
        {columns.map(({ id, label }) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={!hidden.includes(id)}
              disabled={id === locked}
              onChange={() => onToggle(id)}
            />
            {label}
          </label>
        ))}
        {children}
      </div>
    </>
  );
}
