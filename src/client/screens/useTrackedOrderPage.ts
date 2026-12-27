import { useViewer } from '../viewer.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BillingFulfilment,
  TrackedBillPage,
  TrackedBillQuery,
} from '../../shared/billing-contracts.js';
import { errorMessage, RequestError, requestJson } from '../api.js';

export type TrackedOrderView = TrackedBillQuery &
  Required<Pick<TrackedBillQuery, 'filter' | 'search' | 'page'>>;

export type TrackedOrderViews = Map<string, { view: TrackedOrderView; scrollTop: number }>;

type RefreshIssue = { message: string; rejected: boolean };
type SourceCheck = BillingFulfilment | 'manual' | 'automatic';

function issue(cause: unknown): RefreshIssue {
  return {
    message: errorMessage(cause),
    rejected: cause instanceof RequestError && [401, 403, 404, 409, 410].includes(cause.status),
  };
}

/** Reading the saved page and checking the two sources have separate lifetimes. */
export function useTrackedOrderPage(
  companyId: string,
  accountId: string,
  revision: number,
  view: TrackedOrderView,
) {
  const viewer = useViewer();
  const [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    generation: number;
    page?: TrackedBillPage;
    error?: RefreshIssue;
  }>();
  const [checking, setChecking] = useState<SourceCheck>();
  const [refreshIssue, setRefreshIssue] = useState<RefreshIssue>();
  const sourceRequest = useRef<AbortController | null>(null);
  const initialCheckStarted = useRef(false);
  const lastRevision = useRef(revision);
  const observedCheck = useRef<string | undefined>(undefined);
  const refresh = useCallback(
    async (target: SourceCheck = 'automatic', checkId?: string) => {
      if (viewer || sourceRequest.current) return;
      const controller = new AbortController();
      sourceRequest.current = controller;
      initialCheckStarted.current = true;
      setChecking(target);
      setRefreshIssue(undefined);
      const retryGroup = target === 'manual' || target === 'automatic' ? undefined : target;
      try {
        await requestJson(
          '/billing/tracked-refresh',
          {
            companyId,
            accountId,
            ...(retryGroup && { retryGroup, checkId }),
          },
          controller.signal,
        );
        if (!controller.signal.aborted) setGeneration((value) => value + 1);
      } catch (cause) {
        if (!controller.signal.aborted) {
          const expired = retryGroup && cause instanceof RequestError && cause.status === 409;
          setRefreshIssue(
            expired ? { message: errorMessage(cause), rejected: false } : issue(cause),
          );
          if (expired) setGeneration((value) => value + 1);
        }
      } finally {
        if (!controller.signal.aborted) setChecking(undefined);
        if (sourceRequest.current === controller) sourceRequest.current = null;
      }
    },
    [companyId, accountId, viewer],
  );
  useEffect(() => () => sourceRequest.current?.abort(), []);
  useEffect(() => {
    if (lastRevision.current !== revision) {
      lastRevision.current = revision;
      void refresh();
    }
  }, [refresh, revision]);

  const { filter, stage, fromDay, toDay, page } = view;
  const search = view.search.trim();
  const key = JSON.stringify([companyId, accountId, filter, stage, search, fromDay, toDay, page]);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function read() {
      if (pending) return;
      pending = true;
      try {
        const saved = await requestJson<TrackedBillPage>(
          '/billing/tracked-page',
          {
            companyId,
            accountId,
            filter,
            stage,
            search,
            fromDay,
            toDay,
            page,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setResult({ key, generation, page: saved });
        if (saved.hasSnapshot) {
          initialCheckStarted.current = false;
          if (observedCheck.current !== saved.check?.id) setRefreshIssue(undefined);
          observedCheck.current = saved.check?.id;
        }
        if (!saved.hasSnapshot && !initialCheckStarted.current) void refresh();
      } catch (cause) {
        if (controller.signal.aborted) return;
        const error = issue(cause);
        setResult((prior) => ({
          key,
          generation,
          page: !error.rejected && prior?.key === key ? prior.page : undefined,
          error,
        }));
      } finally {
        pending = false;
      }
    }
    void read();
    const interval = setInterval(() => {
      if (document.visibilityState !== 'hidden') void read();
    }, 30_000);
    function onFocus() {
      void read();
    }
    window.addEventListener('focus', onFocus);
    return () => {
      controller.abort();
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [companyId, accountId, filter, stage, search, fromDay, toDay, page, key, generation, refresh]);

  const current = result?.key === key ? result : undefined;
  const error = refreshIssue ?? current?.error;
  return {
    saved: error?.rejected ? undefined : current?.page,
    loading: result?.key !== key || result?.generation !== generation,
    error,
    checking,
    refresh,
  };
}
