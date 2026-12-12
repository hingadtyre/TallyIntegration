import { useEffect, useState } from 'react';
import type { ConnectorStatus, Computer } from '../../shared/connector.js';
import type { AutomationPreviewRow } from '../../shared/automation.js';
import { requestJson, errorMessage } from '../api.js';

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
    <fieldset>
      <legend>{candidate.label}</legend>
      <p>Select the companies this computer supplies.</p>
      {candidate.companies.map((c) => (
        <label className="field" key={c.externalId}>
          <span>
            <input
              type="checkbox"
              checked={ids.includes(c.externalId)}
              onChange={(e) =>
                setIds(
                  e.target.checked ? [...ids, c.externalId] : ids.filter((k) => k !== c.externalId),
                )
              }
            />{' '}
            {c.name}
          </span>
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
export function HostedConnections() {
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
  async function act(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await task();
      setStatus(await requestJson('/hosted'));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel settings-panel">
      <h2>Designated Tally computer</h2>
      {status?.active ? (
        <p>
          <strong>{status.active.label}</strong> ·{' '}
          {status.needsUpdate
            ? 'Connector update required'
            : status.online
              ? 'Connector online'
              : 'Connector offline'}
          <br />
          {status.active.companies.map((c) => c.name).join(', ')}
          {status.lastSeen && <> · Last contact {new Date(status.lastSeen).toLocaleString()}</>}
        </p>
      ) : (
        <p>
          On the PC running Tally, load the intended companies, download and extract the connector,
          then run Install.cmd. Sign in and confirm the computer here.
        </p>
      )}
      <a className="button secondary" href="/hosted/connector.zip">
        Download Windows connector
      </a>
      {status?.active && (
        <p>
          For an update, run the installer on {status.active.label}. To replace this PC, run the
          installer on the new Tally PC and confirm it here.
        </p>
      )}
      {status?.candidate && (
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
      {status?.cutover && (
        <section>
          <h2>Move stock sync to this workspace</h2>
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
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <p>
        <button
          className="text-button"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              await requestJson('/hosted/logout', {});
              window.location.replace('/');
            })
          }
        >
          Sign out
        </button>
      </p>
    </section>
  );
}
