import { useId, useState, type ReactNode } from 'react';
import type { CalculationRow, Snapshot, StockItem } from '../../shared/contracts.js';
import { formatDateTime, formatStockMatches } from '../format.js';

function AffectedListings({
  reason,
  count,
  children,
}: {
  reason: string;
  count: number;
  children: () => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return (
    <div className="calculation-issue" role="group" aria-labelledby={id}>
      <p id={id}>{reason}</p>
      <button
        type="button"
        className="text-button"
        aria-expanded={expanded}
        aria-controls={id + '-listings'}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? 'Hide' : 'Show'} {count} affected {count === 1 ? 'listing' : 'listings'}
      </button>
      <ul id={id + '-listings'} hidden={!expanded}>
        {expanded && children()}
      </ul>
    </div>
  );
}

function SavedInputs({ rows, state }: { rows: CalculationRow[]; state: Snapshot }) {
  let tallyAt: string | undefined;
  let ordersAt: string | undefined;
  let fallback = false;
  for (const { inputs } of rows) {
    if (!inputs) continue;
    if (!tallyAt || inputs.tallyAt < tallyAt) tallyAt = inputs.tallyAt;
    if (inputs.ordersAt && (!ordersAt || inputs.ordersAt < ordersAt)) ordersAt = inputs.ordersAt;
    fallback ||= inputs.fallback;
  }
  if (!tallyAt) return null;
  const now = Date.now();
  const older =
    now - Date.parse(tallyAt) > state.settings.tallySeconds * 1000 ||
    (ordersAt && now - Date.parse(ordersAt) > state.settings.marketplaceSeconds * 1000);
  return (
    <p>
      Saved inputs - Oldest Tally stock {formatDateTime(tallyAt)}
      {ordersAt && <> - Oldest orders checked through {formatDateTime(ordersAt)}</>}
      {(fallback || older) && (
        <strong>
          {' '}
          {fallback && 'A source was unavailable. '}
          {older && 'Some data is older than the scheduled interval. '}
          {state.connectorStatus === 'offline'
            ? 'Refresh inventory can still check Flipkart. Tally stock and bills can be checked when the shop PC reconnects.'
            : 'Use Refresh inventory for newer data.'}
        </strong>
      )}
    </p>
  );
}

export function CalculationFeedback({
  rows,
  reviewDraftIds,
  state,
  busy,
  onFixPack,
}: {
  rows: CalculationRow[];
  reviewDraftIds: Set<string>;
  state: Snapshot;
  busy: boolean;
  onFixPack: (item: StockItem, listingId: string) => void;
}) {
  const listings = new Map(state.listings.map((listing) => [listing.id, listing]));
  const ready = rows.filter((row) => row.status === 'ready');
  const matched = ready.filter((row) => !reviewDraftIds.has(row.listingId)).length;
  const unchecked = ready.filter((row) => {
    const listing = listings.get(row.listingId);
    return listing && (listing.observed === null || !listing.observedAt);
  }).length;
  const blocked = rows.filter((row) => row.status === 'blocked');
  const skipped = rows.filter((row) => row.status === 'skipped-paused').length;
  const issues = new Map<string, CalculationRow[]>();
  for (const row of blocked) {
    const reason = row.reason || 'The calculation could not be completed.';
    const affected = issues.get(reason);
    if (affected) affected.push(row);
    else issues.set(reason, [row]);
  }
  const packOnly = blocked.every((row) => row.fix === 'pack');
  const summary: string[] = [];
  if (matched) summary.push(formatStockMatches(matched));
  const toPublish = ready.length - matched - unchecked;
  if (matched || unchecked) {
    if (toPublish || !unchecked) summary.push(`${toPublish} to publish`);
  } else if (skipped !== rows.length) {
    summary.push(`${ready.length} draft${ready.length === 1 ? '' : 's'} ready`);
  }
  if (unchecked)
    summary.push(`${unchecked} ${unchecked === 1 ? 'needs' : 'need'} a Flipkart check`);
  if (blocked.length)
    summary.push(
      `${blocked.length} listing${blocked.length === 1 ? ' needs' : 's need'} ${packOnly ? 'Set of confirmation' : 'attention'}`,
    );
  if (skipped) summary.push(`${skipped} paused listing${skipped === 1 ? '' : 's'} skipped`);
  return (
    <section className="calculation-results" aria-label="Calculation results">
      <strong role="status">{summary.join(' · ')}</strong>
      <SavedInputs rows={ready} state={state} />
      {Array.from(issues, ([reason, affected]) => (
        <AffectedListings key={reason} reason={reason} count={affected.length}>
          {() =>
            affected.map((row) => {
              const listing = listings.get(row.listingId);
              const item = state.items.find((entry) => entry.id === listing?.itemId);
              const account = state.accounts.find((entry) => entry.id === listing?.accountId);
              return (
                <li key={row.listingId}>
                  <strong>
                    {listing
                      ? [account?.name, listing.sku, listing.location].filter(Boolean).join(' · ')
                      : row.listingId}
                  </strong>
                  {row.fix === 'pack' && item && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      aria-label={`Fix Set of for ${listing?.sku} at ${listing?.location}`}
                      onClick={() => onFixPack(item, row.listingId)}
                    >
                      Fix Set of
                    </button>
                  )}
                </li>
              );
            })
          }
        </AffectedListings>
      ))}
    </section>
  );
}
