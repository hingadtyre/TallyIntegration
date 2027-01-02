import { useState } from 'react';
import { saleDay } from '../../domain/sale-day.js';
import { followUpStatus, validFsn, type SavedReturn } from '../../shared/returns.js';
import { Icon } from '../components.js';
import { formatIndiaDay } from '../format.js';
import { marketplaceStatusLabel } from './MarketplaceOrderLookup.js';

export function shipmentLabel(row: SavedReturn) {
  if (row.status === 'cancelled') return 'Cancelled';
  if (row.shipmentStatus === 'start' && row.status === 'created' && row.type === 'customer_return')
    return 'Awaiting pickup';
  return marketplaceStatusLabel(row.shipmentStatus || row.status);
}

export function CopyId({ label, value }: { label: string; value: string }) {
  const [message, setMessage] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setMessage('Copied');
    } catch {
      setMessage('Select the ID to copy it manually');
    }
  }
  return (
    <>
      <button
        type="button"
        className="icon-button return-copy"
        title={'Copy ' + label}
        aria-label={'Copy ' + label + ' ' + value}
        onBlur={() => setMessage('')}
        onClick={(event) => {
          event.stopPropagation();
          void copy();
        }}
      >
        <Icon name={message === 'Copied' ? 'check' : 'copy'} />
      </button>
      {message && (
        <span role="status" className="return-copy-feedback">
          {message}
        </span>
      )}
    </>
  );
}

export function ReturnProduct({ row }: { row: SavedReturn }) {
  if (!row.sku) return null;
  return (
    <small>
      <span className="sku">{row.sku}</span>
      {validFsn(row.fsn) && (
        <a
          className="icon-button listing-product-link"
          href={'https://www.flipkart.com/product/p/itme?pid=' + row.fsn}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => event.stopPropagation()}
          aria-label={'View ' + row.sku + ' on Flipkart (opens in a new tab)'}
          title="View product on Flipkart (opens in a new tab)"
        >
          <Icon name="external-link" />
        </a>
      )}
    </small>
  );
}

export function ShipmentSummary({ row, today }: { row: SavedReturn; today: string }) {
  const updated = row.updatedDate && saleDay(row.updatedDate);
  const days = updated && Math.floor((Date.parse(today) - Date.parse(updated)) / 86_400_000);
  const active = row.status === 'created';
  return (
    <>
      {shipmentLabel(row)}
      {updated &&
        (active && days && days >= 7 ? (
          <small className="return-alert">Last update {days} days ago</small>
        ) : (
          <small>Updated {formatIndiaDay(updated)}</small>
        ))}
      {active && row.expectedDate && (
        <small>Expected {formatIndiaDay(saleDay(row.expectedDate))}</small>
      )}
      {row.missing && <small className="return-alert">Missing from latest check</small>}
    </>
  );
}

export function PackageSummary({ row }: { row: SavedReturn }) {
  const state = followUpStatus(row);
  const parcels = row.followUp?.packages;
  const received = parcels?.filter((p) => p.receivedOn).length ?? 0;
  const labels = {
    open: 'Open',
    received: 'All received',
    spf: 'Closed by SPF',
    cancelled: row.followUp?.beforePickupReason
      ? 'Cancelled before pickup'
      : 'Cancellation resolved',
  };
  return (
    <>
      <strong>{labels[state]}</strong>
      {parcels ? (
        <small>
          <span>
            {received} of {parcels.length} received
          </span>
          {state === 'open' && received > 0 && (
            <span className="return-alert"> - {parcels.length - received} pending</span>
          )}
        </small>
      ) : (
        state === 'open' && <small>Count unconfirmed</small>
      )}
      {row.originalPackageCount && (
        <small>
          Original shipment - {row.originalPackageCount}{' '}
          {row.originalPackageCount === 1 ? 'package' : 'packages'}
        </small>
      )}
      {state === 'open' && row.status === 'completed' && (
        <small className="return-alert">Verify receipt</small>
      )}
      {state === 'open' && row.status === 'cancelled' && (
        <small className="return-alert">Review cancellation</small>
      )}
    </>
  );
}
