import { useMemo, useEffect, useRef, useState } from 'react';
import type { Snapshot } from '../../shared/contracts.js';
import { activityByDay } from './activity.js';
import { Icon, ActivityList } from '../components.js';
import { errorMessage } from '../api.js';

const levels = {
  info: { label: 'Information', icon: 'check' },
  warning: { label: 'Warning', icon: 'warning' },
  error: { label: 'Error', icon: 'error' },
} as const;

function BusinessActivity({ days }: { days: ReturnType<typeof activityByDay> }) {
  return Array.from(days, ([day, rows]) => (
    <section key={day} aria-label={day}>
      <div className="activity-day">
        <h2>{day}</h2>
        <span>
          {rows.length} {rows.length === 1 ? 'event' : 'events'}
        </span>
      </div>
      {rows.map(({ event, time, title, sku, outcome, context }) => {
        const { label, icon } = levels[event.level];
        return (
          <details key={event.id} className="log-entry">
            <summary>
              <time dateTime={event.at}>{time}</time>
              <span className="event-title">
                <span
                  role="img"
                  aria-label={label}
                  title={label}
                  className={'event-mark level-' + event.level}
                >
                  <Icon name={icon} />
                </span>
                {title}
              </span>
              <span className="outcome">
                {sku && (
                  <>
                    <b>{sku}</b> ·{' '}
                  </>
                )}
                {outcome}
                {context && <small>{context}</small>}
              </span>
              <Icon className="expand" name="chevron" />
            </summary>
            <div className="original-entry">
              <strong>Original entry</strong>
              <code>{event.operation}</code>
              {event.message !== outcome && <p>{event.message}</p>}
            </div>
          </details>
        );
      })}
    </section>
  ));
}

export function ActivityScreen({
  state,
  companyId,
  active,
}: {
  state: Snapshot;
  companyId: string;
  active: boolean;
}) {
  const [activityQuery, setActivityQuery] = useState('');
  const [activityLevel, setActivityLevel] = useState('');
  const [diagnostics, setDiagnostics] = useState(false);
  const [logText, setLogText] = useState<string | null>(null);
  const [followLogs, setFollowLogs] = useState(true);
  const [logsError, setLogsError] = useState('');
  const logsRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (!active || !diagnostics) return;
    const abort = new AbortController();
    let running = false;
    async function load() {
      if (running) return;
      running = true;
      try {
        const response = await fetch('/api/logs', { signal: abort.signal });
        if (!response.ok) throw new Error(`Diagnostics could not be read (${response.status}).`);
        const content = await response.text();
        if (!abort.signal.aborted) {
          setLogText(content);
          setLogsError('');
        }
      } catch (cause) {
        if (!abort.signal.aborted) setLogsError(errorMessage(cause));
      } finally {
        running = false;
      }
    }
    void load();
    const timer = followLogs ? setInterval(() => void load(), 5_000) : undefined;
    return () => {
      abort.abort();
      if (timer) clearInterval(timer);
    };
  }, [active, diagnostics, followLogs]);
  useEffect(() => {
    if (followLogs && logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight;
  }, [active, diagnostics, logText, followLogs]);

  const query = activityQuery.trim().toLocaleLowerCase();
  const days = useMemo(
    () =>
      active && !diagnostics
        ? activityByDay(state.activity, companyId, activityLevel, query)
        : null,
    [state.activity, companyId, activityLevel, query, active, diagnostics],
  );
  if (!active) return null;
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Activity</h1>
          <p>Stock calculations, settings changes and connection checks</p>
        </div>
        <a className="button secondary" href="/api/logs" download="stockbridge-diagnostics.log">
          Export diagnostics
        </a>
      </div>
      <section className="panel journal">
        <div className="activity-tools">
          <div className="activity-views" role="group" aria-label="Activity view">
            <button aria-pressed={!diagnostics} onClick={() => setDiagnostics(false)}>
              Business activity
            </button>
            <button aria-pressed={diagnostics} onClick={() => setDiagnostics(true)}>
              Diagnostics
            </button>
          </div>

          {!diagnostics && (
            <div className="activity-query">
              <label className="search-input">
                <Icon name="search" />
                <input
                  aria-label="Search activity"
                  placeholder="Search activity"
                  value={activityQuery}
                  onChange={(event) => setActivityQuery(event.target.value)}
                />
              </label>
              <select
                aria-label="Activity level"
                value={activityLevel}
                onChange={(event) => setActivityLevel(event.target.value)}
              >
                <option value="">All levels</option>
                <option value="info">Information</option>
                <option value="warning">Warnings</option>
                <option value="error">Errors</option>
              </select>
            </div>
          )}
        </div>
        {diagnostics ? (
          <section className="diagnostic-panel">
            <header className="log-heading">
              <div>
                <h2>Application log</h2>
                <span>Read-only</span>
              </div>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={followLogs}
                  onChange={(event) => setFollowLogs(event.target.checked)}
                />
                Follow every 5 seconds
              </label>
            </header>
            {logsError && (
              <p className="message error" role="alert">
                {logsError}
              </p>
            )}
            <pre
              className="log-console"
              ref={logsRef}
              tabIndex={0}
              aria-label="Application diagnostic log"
            >
              {logText === null
                ? logsError
                  ? ''
                  : 'Loading diagnostics…'
                : logText || 'No diagnostic entries yet.'}
            </pre>
          </section>
        ) : days?.size ? (
          <BusinessActivity days={days} />
        ) : query || activityLevel ? (
          <div className="empty-state compact-empty">
            <h3>No matching activity</h3>
            <button
              className="text-button"
              onClick={() => {
                setActivityQuery('');
                setActivityLevel('');
              }}
            >
              Clear filters
            </button>
          </div>
        ) : (
          <ActivityList events={[]} />
        )}
      </section>
    </>
  );
}
