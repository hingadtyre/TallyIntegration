import type { ShipmentLinkTarget, SplitBillingProgress } from '../../shared/billing-contracts.js';
import { formatIndiaDay } from '../format.js';
import { marketplaceStatusLabel } from './MarketplaceOrderLookup.js';

export function BillingShipments({
  order,
  onRelease,
  disabled,
}: {
  order: SplitBillingProgress;
  onRelease?: (shipment: ShipmentLinkTarget) => void;
  disabled?: boolean;
}) {
  const shipments = order.shipments ?? [];
  if (!shipments.length && !order.unverifiedShipmentLinks?.length) return null;
  const quantity = shipments.reduce((sum, shipment) => sum + shipment.quantity, 0);
  return (
    <details className="billing-shipment-details">
      <summary>
        {shipments.length ? (
          <>
            {shipments.length} shipments ·{' '}
            {order.billedQuantity === undefined
              ? `Ordered quantity ${quantity}`
              : `${order.billedQuantity} of ${quantity} billed`}
          </>
        ) : (
          'Previously linked shipments'
        )}
      </summary>
      <ul>
        {shipments.map((shipment) => (
          <li key={shipment.shipmentId}>
            <strong>Shipment {shipment.shipmentId}</strong>
            <small>
              Quantity {shipment.quantity}
              {shipment.marketplaceStatus &&
                ' · ' + marketplaceStatusLabel(shipment.marketplaceStatus)}
            </small>
            {shipment.invoiceNumber && <small>Flipkart invoice {shipment.invoiceNumber}</small>}
            {shipment.bill ? (
              <small>
                Tally bill {shipment.bill.number} · {formatIndiaDay(shipment.bill.date)}
                {shipment.method &&
                  (shipment.method === 'automatic' ? ' · Automatic' : ' · Seller-confirmed')}
              </small>
            ) : (
              shipment.manualBillId && (
                <small>
                  Previously linked bill {shipment.manualBillNumber ?? shipment.manualBillId}
                </small>
              )
            )}
            {onRelease && shipment.manualBillId && shipment.linkToken && (
              <button
                type="button"
                className="text-button"
                disabled={disabled}
                aria-label={'Release manual match for shipment ' + shipment.shipmentId}
                onClick={() => onRelease(shipment)}
              >
                Release manual match
              </button>
            )}
          </li>
        ))}
        {order.unverifiedShipmentLinks?.map((link) => (
          <li key={link.shipmentId}>
            Shipment {link.shipmentId} · Previously linked bill{' '}
            {link.manualBillNumber ?? link.manualBillId}
            {onRelease && link.linkToken && (
              <button
                type="button"
                className="text-button"
                disabled={disabled}
                onClick={() => onRelease(link)}
              >
                Release manual match
              </button>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
