import type { ReactNode } from 'react';
import { CheckTime, Icon } from '../components.js';

export function MarketplaceAccountCard({
  name,
  platform,
  logo,
  subtitle,
  demo,
  status,
  mapped,
  total,
  details,
  checkedAt,
  checkFailed,
  refreshedAt,
  refreshFailed,
  pending,
  children,
  onOpen,
  onCheck,
  onCredentials,
  onDisconnect,
  disabled,
  disconnectHint,
}: {
  name: string;
  platform: string;
  logo: ReactNode;
  subtitle?: string;
  demo: boolean;
  status: string;
  mapped?: number;
  total?: number;
  details: ReactNode;
  checkedAt?: string | null;
  checkFailed?: boolean;
  refreshedAt?: string | null;
  refreshFailed?: boolean;
  pending: string;
  children?: ReactNode;
  onOpen?: () => void;
  onCheck: () => void;
  onCredentials: () => void;
  onDisconnect: () => void;
  disabled: boolean;
  disconnectHint?: string;
}) {
  return (
    <article className="panel marketplace-account" aria-label={name} aria-busy={!!pending}>
      <header className="account-overview">
        {logo}
        <div>
          <h2>{name}</h2>
          <small>
            {platform}
            {subtitle && ' · ' + subtitle}
          </small>
        </div>
        <span
          className={'check-indicator ' + (demo || status === 'Connected' ? 'is-ok' : 'is-warning')}
        >
          {demo ? 'Sample account' : status}
        </span>
        <button className="button primary marketplace-open" onClick={onOpen}>
          Open listings <Icon name="arrow" />
        </button>
      </header>
      <div className="account-receipts">
        <dl>
          <div>
            <dt>Tally mappings</dt>
            <dd>
              {mapped === undefined || total === undefined
                ? 'Not checked'
                : mapped + ' of ' + total + ' listings'}
            </dd>
          </div>
          {details}
        </dl>
        <div className="source-check-times">
          {!demo && (
            <CheckTime
              source={platform + ' connection'}
              action="Last checked"
              at={checkedAt}
              emptyLabel="No manual check yet."
              failed={checkFailed}
            />
          )}
          <CheckTime
            source={platform + ' listings (' + name + ')'}
            action="Last refreshed"
            at={refreshedAt}
            failed={refreshFailed}
          />
        </div>
      </div>
      {children}
      <div className="marketplace-account-actions">
        <button className="text-button" disabled={disabled || demo} onClick={onCheck}>
          <Icon name="refresh" /> {pending === 'check' ? 'Checking…' : 'Check connection'}
        </button>
        {!demo && (
          <button className="text-button" disabled={disabled} onClick={onCredentials}>
            Update credentials
          </button>
        )}
        <button
          className="text-button text-danger"
          disabled={disabled || !!disconnectHint}
          title={disconnectHint}
          onClick={onDisconnect}
        >
          {pending === 'disconnect' ? 'Disconnecting…' : 'Disconnect locally'}
        </button>
        {disconnectHint && <small>{disconnectHint}</small>}
      </div>
    </article>
  );
}
