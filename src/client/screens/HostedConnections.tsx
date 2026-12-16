import { useViewer } from '../viewer.js';
import { useEffect, useState } from 'react';
import type { ConnectorStatus, Computer } from '../../shared/connector.js';
import type { Snapshot } from '../../shared/contracts.js';
import type { AutomationPreviewRow } from '../../shared/automation.js';
import { requestJson, errorMessage } from '../api.js';
import { Icon } from '../components.js';
import { formatDateTime } from '../format.js';

function DesignateComputer({
  candidate,
  replacing,
  busy,
  activate,
}: {
  candidate: Computer;
  replacing: boolean;
  busy: boolean;
  activate: (ids: string[]) => void;
}) {
  const [ids, setIds] = useState<string[]>(
    candidate.companies.length === 1 ? [candidate.companies[0].externalId] : [],
  );
  return (
    <fieldset className="connector-candidate" disabled={busy}>
      <legend>{candidate.label}</legend>
      <p>Select the companies this computer supplies.</p>
      {candidate.companies.map((c) => (
        <label className="checkbox-label" key={c.externalId}>
          <input
            type="checkbox"
            checked={ids.includes(c.externalId)}
            onChange={(e) =>
              setIds(
                e.target.checked ? [...ids, c.externalId] : ids.filter((k) => k !== c.externalId),
              )
            }
          />
          {c.name}
        </label>
      ))}
      <button
        className="button primary"
        disabled={busy || !ids.length}
        onClick={() => activate(ids)}
      >
        {replacing ? 'Replace Tally computer' : 'Use this Tally computer'}
      </button>
    </fieldset>
  );
}
function connectorAdvice(status: ConnectorStatus, state: Snapshot) {
  if (status.needsUpdate)
    return 'Download the latest connector and run Install.cmd on this computer.';
  if (!status.online)
    return 'Check that the PC is awake, the installing Windows user is signed in and the internet is available. Run Status.cmd from the extracted connector folder, then Restart.cmd if needed.';
  if (state.connection.tally === 'offline')
    return 'The connector is online. The last Tally check failed. Check that Tally is running and its HTTP port matches Settings.';
  const missing = state.companies.filter((c) => c.stockIssue === 'unloaded');
  if (missing.length)
    return (
      'Open the missing companies in Tally: ' +
      missing.map((c) => c.name).join(', ') +
      '. The next stock check will retry automatically.'
    );
  if (state.companies.some((c) => c.stockIssue === 'read-failed'))
    return 'A stock read failed. Check that the selected companies are open in Tally. See the last successful read below.';
  return 'Last contact shows connector activity. Check Last read below for each company’s most recent stock balance.';
}

export function HostedConnections({ state }: { state: Snapshot }) {
  const viewer = useViewer();
  const [status, setStatus] = useState<(ConnectorStatus & { cutover: boolean }) | null>(null);
  const [review, setReview] = useState<{ id: string; rows: AutomationPreviewRow[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const next = await requestJson<ConnectorStatus & { cutover: boolean }>(
          '/hosted',
          undefined,
          controller.signal,
        );
        if (!controller.signal.aborted) setStatus(next);
      } catch (e) {
        if (!controller.signal.aborted) setError(errorMessage(e));
      }
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, []);
  async function act(task: () => Promise<void>, reloadStatus = true) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await task();
      if (reloadStatus) setStatus(await requestJson('/hosted'));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel connection-card hosted-connector">
      <div className="section-intro">
        <Icon name="connections" />
        <div>
          <h2>Designated Tally computer</h2>
          {status?.active ? (
            <p>
              Install updates on <strong>{status.active.label}</strong>. To switch computers,
              install the connector on the new Tally PC and confirm it here.
            </p>
          ) : (
            <p>
              On the PC running Tally, load your companies and extract the connector ZIP. Run{' '}
              <strong>Install.cmd</strong>, sign in, then confirm the computer here.
            </p>
          )}
        </div>
      </div>
      {status?.active && (
        <dl className="connection-details">
          <div>
            <dt>{status.active.label}</dt>
            <dd>
              <span
                className={`badge ${status.online && !status.needsUpdate ? 'badge-green' : 'badge-amber'}`}
              >
                {status.needsUpdate
                  ? 'Connector update required'
                  : status.online
                    ? 'Connector online'
                    : 'Connector offline'}
              </span>
            </dd>
          </div>
          <div>
            <dt>Companies</dt>
            <dd>{status.active.companies.map((c) => c.name).join(', ')}</dd>
          </div>
          {status.lastSeen !== null && (
            <div>
              <dt>Last contact</dt>
              <dd>{formatDateTime(status.lastSeen)}</dd>
            </div>
          )}
        </dl>
      )}
      {status?.active && <p className="connection-note">{connectorAdvice(status, state)}</p>}
      <div className="connection-actions">
        {!viewer && (
          <a className="button secondary" href="/hosted/connector.zip">
            Download Windows connector
          </a>
        )}
        <button
          className="text-button"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              await requestJson('/hosted/logout', {});
              window.location.replace('/');
            }, false)
          }
        >
          Sign out
        </button>
      </div>
      {!viewer && status?.candidate && (
        <DesignateComputer
          key={status.candidate.id}
          candidate={status.candidate}
          replacing={!!status.active}
          busy={busy}
          activate={(companies) => {
            const candidate = status.candidate!;
            if (
              status.active &&
              !window.confirm(
                'Replace ' +
                  status.active.label +
                  ' with ' +
                  candidate.label +
                  ' as the Tally source?',
              )
            )
              return;
            void act(async () => {
              await requestJson('/hosted/activate', { id: candidate.id, companies });
              setNotice('Computer connected. Choose Check & discover companies to read Tally.');
            });
          }}
        />
      )}
      {!viewer && status?.cutover && (
        <section className="connector-migration">
          <h3>Move stock sync to this workspace</h3>
          <p>
            Reconnect each seller account. Stop the local publisher before resuming hosted updates.
          </p>
          <button
            className="button secondary"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                setReview(null);
                setReview(await requestJson('/hosted/cutover', {}));
              })
            }
          >
            {busy ? 'Checking…' : 'Refresh and review migration'}
          </button>
          {review && (
            <>
              <p>
                {review.rows.filter((r) => r.status === 'ready').length} ready to resume ·{' '}
                {review.rows.filter((r) => r.status === 'paused').length} staying paused ·{' '}
                {review.rows.filter((r) => r.status === 'waiting').length} needing review
              </p>
              <ul>
                {review.rows.map((r) => (
                  <li key={r.listingId}>
                    {r.account} · {r.sku} · {r.location}:{' '}
                    {r.status === 'ready'
                      ? 'Ready to resume'
                      : r.status === 'paused'
                        ? 'Stays paused'
                        : 'Needs review'}
                    {r.status === 'ready' &&
                      ' · verified stock ' + String(r.observed ?? 'unknown') + ' → ' + r.proposed}
                    {r.reason && ' · ' + r.reason}
                  </li>
                ))}
              </ul>
              <button
                disabled={busy}
                className="button primary"
                onClick={() =>
                  void act(async () => {
                    await requestJson('/hosted/confirm', { id: review.id });
                    setReview(null);
                    setNotice('Migration completed. Eligible destinations can now sync.');
                  })
                }
              >
                Confirm migration and resume ready locations
              </button>
            </>
          )}
        </section>
      )}
      {error && (
        <div className="message error" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="message success" role="status">
          {notice}
        </div>
      )}
    </section>
  );
}
