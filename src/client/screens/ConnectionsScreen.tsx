import { HostedConnections } from './HostedConnections.js';
import type { Snapshot } from '../../shared/contracts.js';
import type { Workspace } from '../useWorkspace.js';
import { CheckTime, Icon } from '../components.js';
import { formatCompanyStockIssue, formatDateTime as time } from '../format.js';
import { CustomerSetup } from '../CustomerSetup.js';

export function ConnectionsScreen({
  state,
  workspace,
  onOpenSettings,
  onOpenMarketplaces,
}: {
  state: Snapshot;
  workspace: Workspace;
  onOpenSettings: () => void;
  onOpenMarketplaces?: () => void;
}) {
  const { busy, refreshTally } = workspace;
  const checkingTally = busy === 'Refreshing Tally';
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Connections</h1>
          <p>
            {state.hosted
              ? 'Check the designated Tally computer or open a seller account.'
              : 'Check Tally on this computer or open a seller account.'}
          </p>
        </div>
      </div>
      <div className="connection-grid">
        {state.hosted && <HostedConnections state={state} />}
        <section className="panel connection-card">
          <div className="connection-card-top">
            <h2>Tally</h2>
            <span
              className={`badge ${state.connection.tally === 'online' ? 'badge-green' : 'badge-amber'}`}
            >
              {state.mode === 'demo'
                ? 'Sample data'
                : state.connection.tally === 'online'
                  ? 'Connected'
                  : state.connection.tally === 'offline'
                    ? 'Offline'
                    : 'Not checked'}
            </span>
          </div>
          <p>
            Discover companies loaded on{' '}
            {state.hosted ? 'the designated Tally computer' : 'this computer'}.
          </p>
          <details
            className="tally-check-details"
            open={state.connectorUnavailable || state.connection.tally === 'offline'}
          >
            <summary>Connection details</summary>
            <div className="source-check-times">
              <CheckTime
                source="Tally connection"
                action="Last checked"
                at={state.connection.lastChecked}
                failed={state.connectorUnavailable || state.connection.tally === 'offline'}
              />
            </div>
            <dl className="connection-details">
              <div>
                <dt>Address</dt>
                <dd>{state.settings.tallyUrl}</dd>
              </div>
              <div>
                <dt>Next stock check</dt>
                <dd>{time(state.connection.nextPoll)}</dd>
              </div>
              <div>
                <dt>Companies found</dt>
                <dd>
                  {state.connection.tally === 'online'
                    ? state.companies.filter((company) => company.stockIssue !== 'unloaded').length
                    : 'Unknown'}
                </dd>
              </div>
            </dl>
            <div className="connection-note">{state.connection.message}</div>
          </details>
          {state.mode === 'live' && state.companies.length > 0 && (
            <dl className="connection-details">
              {state.companies.map((company) => (
                <div key={company.id}>
                  <dt>{company.name}</dt>
                  <dd>
                    {company.stockIssue && <strong>{formatCompanyStockIssue(company)}. </strong>}
                    <CheckTime source="Tally stock" action="Last read" at={company.lastSuccess} />
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <div className="connection-actions">
            <button
              className="button primary"
              disabled={state.viewer || (!!busy && !checkingTally)}
              aria-disabled={checkingTally || undefined}
              onClick={() => {
                if (!busy) void refreshTally();
              }}
            >
              <Icon name="refresh" className={checkingTally ? 'spin' : ''} />
              {checkingTally ? 'Checking Tally…' : 'Check & discover companies'}
            </button>
            <button className="text-button" onClick={onOpenSettings}>
              Open Tally settings
            </button>
          </div>
        </section>
        <section className="panel connection-card">
          <h2>Marketplace accounts</h2>
          <p>Open a seller account to refresh listings or edit a stock quantity or price.</p>
          <button className="button secondary" onClick={onOpenMarketplaces}>
            Open Marketplaces
          </button>
        </section>
      </div>
      {!state.hosted && <CustomerSetup onOpenSettings={onOpenSettings} />}
      <details className="panel setup-panel connection-help">
        <summary>If Tally does not connect</summary>
        <ol>
          <li>
            <strong>
              Keep Tally open on {state.hosted ? 'the designated computer' : 'this computer'}.
            </strong>
            <span>Load the company you want to check before trying discovery again.</span>
          </li>
          <li>
            <strong>Check that the ports match.</strong>
            <span>
              The number at the end of the connection address must match Tally's HTTP port.
            </span>
          </li>
          <li>
            <strong>Follow Tally's restart prompt.</strong>
            <span>
              If Tally asks you to restart after enabling its connection, reopen your company
              afterward.
            </span>
          </li>
          <li>
            <strong>Keep the error details for support.</strong>
            <span>
              Open Activity for the check history. Diagnostics contains details you can export.
            </span>
          </li>
        </ol>
        <button className="text-button" onClick={() => onOpenSettings()}>
          {state.hosted ? 'Manage connection settings' : 'Manage local connection settings'}{' '}
          <Icon name="arrow" />
        </button>
      </details>
    </>
  );
}
