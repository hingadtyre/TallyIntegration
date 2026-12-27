import type { BillingMarketplaceStatus, OrderStage } from './billing-contracts.js';

type Stage = Exclude<OrderStage, 'all'>;

export function shipmentStage(row: BillingMarketplaceStatus): Stage {
  switch (row.marketplaceStatus) {
    case 'CANCELLED':
    case 'DELIVERED':
    case 'COMPLETED':
    case 'RETURN_REQUESTED':
    case 'RETURNED':
      return 'completed';
    case 'PICKUP_COMPLETE':
    case 'SHIPPED':
      return 'transit';
    case 'READY_TO_DISPATCH':
      return row.marketplaceHold ? 'hold' : 'dispatch';
    case 'FORM_FAILED':
    case 'PACKED':
    case 'PACKING_IN_PROGRESS':
      return row.marketplaceHold ? 'hold' : 'pack';
    case 'APPROVED':
      if (row.marketplaceHold) return 'hold';
      // Use the time Flipkart verified this shipment so saved counts and rows agree.
      return row.dispatchAfterDate &&
        row.statusVerifiedAt &&
        Date.parse(row.dispatchAfterDate) > Date.parse(row.statusVerifiedAt)
        ? 'upcoming'
        : 'accept';
    default:
      return row.marketplaceHold ? 'hold' : 'unknown';
  }
}

export function orderStage(
  order: BillingMarketplaceStatus & { shipments?: BillingMarketplaceStatus[]; savedStage?: Stage },
): Stage {
  if (order.savedStage) return order.savedStage;
  if (!order.shipments?.length) return shipmentStage(order);
  const stages = new Set(order.shipments.map(shipmentStage));
  const sequence: Stage[] = [
    'hold',
    'upcoming',
    'accept',
    'pack',
    'dispatch',
    'transit',
    'unknown',
  ];
  return sequence.find((stage) => stages.has(stage)) ?? 'completed';
}
