import { useMemo, useState } from 'react';
import { BillingShipments } from './BillingShipments.js';
import type { BillingReport } from '../../shared/billing-contracts.js';
import { formatIndiaDay } from '../format.js';
import { BillingOrderStatus } from './MarketplaceOrderLookup.js';
const pageSize = 50;

export function BilledOrders({ report }: { report: BillingReport }) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(pageSize);
  function changeQuery(value: string) {
    setQuery(value);
    setLimit(pageSize);
  }
  const ordered = useMemo(() => {
    const billed = report.rows.filter(
      (row) => row.status === 'matched' && (row.bill || row.shipments?.some((s) => s.bill)),
    );
    return billed.sort(
      (a, b) =>
        (b.orderDate ?? '').localeCompare(a.orderDate ?? '') ||
        a.orderItemId.localeCompare(b.orderItemId),
    );
  }, [report]);
  const search = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      !search
        ? ordered
        : ordered.filter((row) =>
            [
              row.orderId,
              row.orderItemId,
              row.bill?.number,
              ...(row.shipments ?? []).map((s) => s.bill?.number),
            ].some((value) => value?.toLowerCase().includes(search)),
          ),
    [ordered, search],
  );
  return (
    <>
      <div className="billing-filters">
        <div className="billing-search">
          <label className="field">
            <span>Search by bill or order number</span>
            <input
              type="search"
              value={query}
              onChange={(event) => changeQuery(event.target.value)}
              placeholder="Bill number, order ID or order item ID"
            />
          </label>
          {query && (
            <button className="text-button" onClick={() => changeQuery('')}>
              Clear search
            </button>
          )}
        </div>
      </div>
      {matches.length > 0 ? (
        <>
          <p>
            {matches.length > limit ? 'Showing ' + limit + ' of ' : ''}
            {matches.length} billed order {matches.length === 1 ? 'item' : 'items'}
          </p>
          <div className="table-scroll">
            <table className="billing-table" aria-label="Billed order items">
              <thead>
                <tr>
                  <th>Order item</th>
                  <th>SKU</th>
                  <th>Marketplace status</th>
                  <th>Tally bill</th>
                  <th>Match method</th>
                </tr>
              </thead>
              <tbody>
                {matches.slice(0, limit).map((row) => (
                  <tr key={row.orderItemId}>
                    <td>
                      <strong>{row.orderItemId}</strong>
                      <small>Order ID {row.orderId}</small>
                      {row.orderDate && <small>Ordered {formatIndiaDay(row.orderDate)}</small>}
                    </td>
                    <td data-label="SKU">{row.sku}</td>
                    <td data-label="Marketplace status">
                      <BillingOrderStatus order={row} />
                    </td>
                    <td data-label="Tally bill">
                      {row.bill && (
                        <>
                          <strong>{row.bill.number}</strong>
                          <small>{formatIndiaDay(row.bill.date)}</small>
                        </>
                      )}
                      <BillingShipments order={row} />
                    </td>
                    <td data-label="Match method">
                      {row.bill
                        ? row.manualBillId === row.bill.id
                          ? 'Seller-confirmed'
                          : 'Automatic'
                        : 'By shipment'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {matches.length > limit && (
            <div className="billing-filters">
              <button
                className="button secondary"
                onClick={() => setLimit((value) => value + pageSize)}
              >
                Show more billed orders
              </button>
            </div>
          )}
        </>
      ) : (
        <p role="status">
          {search
            ? 'No billed order items match your search.'
            : 'No billed order items were found.'}
        </p>
      )}
    </>
  );
}
