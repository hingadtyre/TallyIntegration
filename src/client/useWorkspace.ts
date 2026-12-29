import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CalculationResult,
  InventoryDraftAction,
  InventoryPublishResult,
  InventoryPublishRow,
  InventoryRefreshResult,
  Review,
  Snapshot,
} from '../shared/contracts.js';
import type { AutomationPreview } from '../shared/automation.js';
import { errorMessage, requestJson, type ActionResult } from './api.js';

interface BackupResult {
  path: string;
  verified: true;
}

type InventoryRefreshFeedback = {
  pending: boolean;
  backgroundId?: string;
  progress?: string;
  result?: { kind: 'success' | 'warning' | 'error'; message: string };
};

function refreshFeedback(
  feedback: InventoryRefreshFeedback | undefined,
  state: Snapshot | null,
): InventoryRefreshFeedback | undefined {
  if (!feedback?.backgroundId) return feedback;
  const job = state?.inventoryRefreshes?.find((row) => row.id === feedback.backgroundId);
  if (job?.pending) return { ...feedback, pending: false, progress: job.message };
  const first = feedback.result;
  const message = [
    first?.message,
    job?.message ?? 'Flipkart refresh status unavailable. Refresh again to verify.',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    pending: false,
    result: {
      kind:
        !job || !first || first.kind === 'error' ? 'error' : job.partial ? 'warning' : first.kind,
      message,
    },
  };
}

const draftCommands = {
  calculate: { path: '/calculate', label: 'Calculating' },
  resume: { path: '/pause', label: 'Preparing resume proposals' },
  zero: { path: '/zero', label: 'Preparing zero stock' },
};

function inventoryScope(companyId: string, accountId: string) {
  return JSON.stringify([companyId, accountId]);
}

/** Owns the server snapshot and command feedback, not individual screen controls. */
export function useWorkspace() {
  const [state, setState] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [notice, setNotice] = useState('');
  const [inventoryRefreshes, setInventoryRefreshes] = useState<
    Record<string, InventoryRefreshFeedback>
  >({});
  const mounted = useRef(false);
  const actionInFlight = useRef(false);
  const snapshotGeneration = useRef(0);
  const feedbackGeneration = useRef(0);

  const clearActionFeedback = useCallback(() => {
    feedbackGeneration.current++;
    setError('');
    setNotice('');
  }, []);

  const observeSnapshot = useCallback(async (signal?: AbortSignal) => {
    if (!mounted.current || actionInFlight.current) return;
    const generation = ++snapshotGeneration.current;
    const isCurrent = () =>
      mounted.current && !signal?.aborted && generation === snapshotGeneration.current;
    try {
      const next = await requestJson<Snapshot>('/state', undefined, signal);
      // A slow observation must not replace a newer observation or command response.
      if (isCurrent()) {
        setState(next);
        // Keep a completed receipt in its tab after the server retires the job.
        setInventoryRefreshes((current) => {
          let updated = current;
          for (const [scope, feedback] of Object.entries(current)) {
            if (!feedback.backgroundId) continue;
            const result = refreshFeedback(feedback, next);
            if (!result || result.backgroundId) continue;
            if (updated === current) updated = { ...current };
            updated[scope] = result;
          }
          return updated;
        });
        setPollError('');
      }
    } catch (cause) {
      if (isCurrent()) setPollError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const abort = new AbortController();
    let pollInFlight = false;
    async function poll() {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        await observeSnapshot(abort.signal);
      } finally {
        pollInFlight = false;
      }
    }

    void poll();
    const timer = setInterval(() => void poll(), 15_000);
    return () => {
      mounted.current = false;
      abort.abort();
      clearInterval(timer);
    };
  }, [observeSnapshot]);

  const runAction = useCallback(
    async <T>(
      label: string,
      operation: (reportWarning: (message: string) => void) => Promise<T>,
      success: string | ((value: T) => string) | null,
    ): Promise<ActionResult<T>> => {
      if (actionInFlight.current)
        return { ok: false, error: 'Wait for the current action to finish.' };
      actionInFlight.current = true;
      const generation = feedbackGeneration.current;
      const feedbackCurrent = () => mounted.current && generation === feedbackGeneration.current;
      snapshotGeneration.current++;
      setBusy(label);
      setError('');
      setNotice('');
      try {
        const value = await operation((message) => {
          if (feedbackCurrent()) setError(message);
        });
        if (feedbackCurrent() && success !== null)
          setNotice(typeof success === 'function' ? success(value) : success);
        return { ok: true, value };
      } catch (cause) {
        const message = errorMessage(cause);
        if (feedbackCurrent() && success !== null) setError(message);
        return { ok: false, error: message };
      } finally {
        actionInFlight.current = false;
        if (mounted.current) setBusy('');
      }
    },
    [],
  );

  const mutate = useCallback(
    (
      path: string,
      body: unknown,
      label: string,
      success: string | ((snapshot: Snapshot) => string),
    ): Promise<ActionResult<Snapshot>> =>
      runAction(
        label,
        async () => {
          const next = await requestJson<Snapshot>(path, body);
          if (mounted.current) setState(next);
          return next;
        },
        success,
      ),
    [runAction],
  );

  const prepareReview = useCallback(
    (companyId: string, listingIds: string[]) =>
      runAction(
        'Preparing review',
        () => requestJson<Review>('/review', { companyId, listingIds }),
        '',
      ),
    [runAction],
  );

  const calculate = useCallback(
    (
      companyId: string,
      listingIds: string[],
      action: InventoryDraftAction = 'calculate',
      listingVersion?: number,
    ) =>
      runAction(
        draftCommands[action].label,
        async () => {
          const { calculation, ...next } = await requestJson<CalculationResult>(
            draftCommands[action].path,
            {
              companyId,
              listingIds,
              ...(action === 'zero' && listingIds.length > 1 && { allowPartial: true }),
              ...(action === 'resume' && { paused: false, listingVersion }),
            },
          );
          if (mounted.current) setState(next);
          return calculation;
        },
        (rows) =>
          action === 'zero' && rows.length && rows.every((row) => row.status === 'ready')
            ? 'Zero-stock drafts saved. Review and publish to pause Tally sync for these locations.'
            : '',
      ),
    [runAction],
  );

  const previewAutomation = (companyId: string) =>
    runAction(
      'Checking company stock',
      () => requestJson<AutomationPreview>('/automation/preview', { companyId }),
      '',
    );

  const tryAutomation = (companyId: string, previewId: string, listingId: string) =>
    runAction(
      'Trying one listing',
      () =>
        requestJson<InventoryPublishRow>('/automation/trial', { companyId, previewId, listingId }),
      '',
    );

  const reloadSnapshot = useCallback(async () => {
    const next = await requestJson<Snapshot>('/state');
    if (mounted.current) {
      setState(next);
      setPollError('');
    }
    return next;
  }, []);

  const publishReview = useCallback(
    (reviewId: string, keepBackOverrides?: string[]) =>
      runAction(
        'Publishing reviewed stock',
        async (reportWarning) => {
          const result = await requestJson<InventoryPublishResult>('/publish', {
            reviewId,
            keepBackOverrides,
          });
          try {
            await reloadSnapshot();
          } catch {
            reportWarning(
              'Publication results are available. Inventory will refresh on the next check.',
            );
          }
          return result;
        },
        '',
      ),
    [runAction, reloadSnapshot],
  );

  const discardReviewedProposal = useCallback(
    (reviewId: string, listingId: string) =>
      runAction(
        'Discarding proposal',
        async () => {
          const { review, snapshot } = await requestJson<{ review: Review; snapshot: Snapshot }>(
            '/review/discard',
            { reviewId, listingId },
          );
          if (mounted.current) setState(snapshot);
          return review;
        },
        null,
      ),
    [runAction],
  );

  const refreshSnapshot = useCallback(
    () => runAction('Loading saved inventory', reloadSnapshot, ''),
    [runAction, reloadSnapshot],
  );

  const refreshInventory = useCallback(
    async (companyId: string, accountId: string, label: string, feedbackAccount = accountId) => {
      if (actionInFlight.current) return;
      const key = inventoryScope(companyId, feedbackAccount);
      let resultKey = key;
      let backgroundId: string | undefined;
      setInventoryRefreshes((current) => ({
        ...current,
        [key]: { pending: true },
      }));
      const result = await runAction(
        label,
        async () => {
          const { refresh, ...next } = await requestJson<InventoryRefreshResult>(
            '/inventory/refresh',
            {
              companyId: companyId || undefined,
              accountId: accountId || undefined,
              background: true,
            },
          );
          // Discovery can replace the empty selector before even a partial result is shown.
          if (!companyId && next.companies.length) {
            resultKey = inventoryScope(
              next.companies[0].id,
              feedbackAccount || (next.accounts.length === 1 ? next.accounts[0].id : ''),
            );
          }
          if (mounted.current) setState(next);
          backgroundId = refresh.backgroundId;
          return refresh;
        },
        null,
      );
      if (mounted.current)
        setInventoryRefreshes((current) => {
          const updated = { ...current };
          if (resultKey !== key) delete updated[key];
          updated[resultKey] = {
            pending: false,
            backgroundId,
            result: result.ok
              ? {
                  kind: result.value.partial ? 'warning' : 'success',
                  message: result.value.message,
                }
              : { kind: 'error', message: result.error },
          };
          return updated;
        });
    },
    [runAction],
  );

  const refreshTally = useCallback(
    (companyId?: string): Promise<ActionResult<Snapshot>> =>
      runAction(
        'Refreshing Tally',
        async () => {
          const next = await requestJson<Snapshot>(
            '/refresh',
            companyId ? { companyId } : { discoveryOnly: true },
          );
          // A completed request can contain a failed Tally check and retained observations.
          if (mounted.current) setState(next);
          const selected = companyId && next.companies.find((row) => row.id === companyId);
          if (
            next.mode === 'live' &&
            (next.connection.tally !== 'online' || (selected && selected.stockIssue))
          )
            throw new Error(next.connection.message);
          return next;
        },
        (next) => next.connection.message,
      ),
    [runAction],
  );

  const backUpNow = useCallback(
    () =>
      runAction(
        'Creating backup',
        async (reportWarning) => {
          const backup = await requestJson<BackupResult>('/backup', {});
          try {
            await reloadSnapshot();
          } catch {
            // The backup already succeeded. A failed history refresh must not turn
            // that confirmed result into an apparent backup failure.
            reportWarning('Backup verified. Activity could not be refreshed yet.');
          }
          return backup;
        },
        (backup) => `Verified backup saved: ${backup.path}`,
      ),
    [runAction, reloadSnapshot],
  );

  return {
    state,
    busy,
    error: error || pollError,
    notice,
    mutate,
    calculate,
    observeSnapshot,
    refreshSnapshot,
    refreshInventory,
    inventoryRefreshFeedback: (
      companyId: string,
      accountId: string,
    ): InventoryRefreshFeedback | undefined => {
      const feedback = inventoryRefreshes[inventoryScope(companyId, accountId)];
      return refreshFeedback(feedback, state);
    },
    dismissInventoryRefresh: (companyId: string, accountId: string) => {
      const key = inventoryScope(companyId, accountId);
      setInventoryRefreshes((current) => ({
        ...current,
        [key]: { pending: false },
      }));
    },
    refreshTally,
    prepareReview,
    previewAutomation,
    tryAutomation,
    publishReview,
    discardReviewedProposal,
    backUpNow,
    clearActionFeedback,
    dismissError: () => {
      if (error) setError('');
      else setPollError('');
    },
    dismissNotice: () => setNotice(''),
  };
}

export type Workspace = ReturnType<typeof useWorkspace>;
