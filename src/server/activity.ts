import { randomUUID } from 'node:crypto';
import type { Activity, Snapshot } from '../shared/contracts.js';

/** Display history expires independently of operational order receipts. */
export function activityCutoff(): number {
  return Date.now() - 90 * 86400_000;
}

/** Business history is part of the same transaction as the command it describes. */
export function recordActivity(
  state: Pick<Snapshot, 'activity'>,
  operation: string,
  message: string,
  details: Pick<Partial<Activity>, 'companyId' | 'listingId' | 'level'> = {},
): void {
  state.activity.unshift({
    id: randomUUID(),
    at: new Date().toISOString(),
    level: 'info',
    operation,
    message,
    ...details,
  });
  const oldestRetainedTime = activityCutoff();
  state.activity = state.activity.filter((event) => Date.parse(event.at) >= oldestRetainedTime);
}
