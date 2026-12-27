import { FlipkartBillingClient, type FlipkartBillingOrder } from '../adapters/flipkart-billing.js';
import type { TallyCompany, TallySalesBill } from '../adapters/tally.js';
import type { BillingSources } from './billing-service.js';

type OrderReader = Pick<
  BillingSources['orders'],
  'readStockOrders' | 'reconcileStockOrders' | 'readFulfilmentOrders'
>;

/** Fresh for each independent order check. Only equal, read-only requests share observations. */
export class ScheduledOrderReadBatch {
  private readonly cutoffs = new Map<string, string>();
  private readonly sellers = new Map<
    string,
    { token: string; revision: number | undefined; reader: OrderReader }
  >();
  private readonly vouchers = new Map<string, Promise<TallySalesBill[]>>();

  cutoff(companyId: string): string {
    const previous = this.cutoffs.get(companyId);
    if (previous) return previous;
    const to = new Date().toISOString();
    this.cutoffs.set(companyId, to);
    return to;
  }

  orders(
    source: BillingSources['orders'],
    companyId: string,
    accountId: string,
    token: string,
    revision?: number,
  ): OrderReader {
    const key = JSON.stringify([companyId, accountId]);
    const previous = this.sellers.get(key);
    if (previous?.token === token && previous.revision === revision) return previous.reader;
    const sourceReader =
      source instanceof FlipkartBillingClient ? source.forOrderCheck(token) : source;
    const readGroup = sourceReader.readFulfilmentOrders?.bind(sourceReader);
    const groups = new Map<
      string,
      Promise<{ orders: FlipkartBillingOrder[]; incomplete: boolean }>
    >();
    const reader: OrderReader = {
      readStockOrders: sourceReader.readStockOrders?.bind(sourceReader),
      reconcileStockOrders: sourceReader.reconcileStockOrders?.bind(sourceReader),
      readFulfilmentOrders:
        readGroup &&
        (async (access, from, to, group, invoices = false, follow, onIncomplete) => {
          if (access !== token)
            return readGroup(access, from, to, group, invoices, follow, onIncomplete);
          const query = JSON.stringify([
            from,
            to,
            group,
            invoices,
            follow?.map((o) => [
              o.orderId,
              o.orderItemId,
              o.stockShipmentId,
              o.shipments?.map((part) => part.shipmentId),
            ]),
          ]);
          let read = groups.get(query);
          if (!read) {
            let incomplete = false;
            read = readGroup(access, from, to, group, invoices, follow, () => {
              incomplete = true;
            }).then((orders) => ({ orders, incomplete }));
            groups.set(query, read);
          }
          const result = await read;
          if (result.incomplete) onIncomplete?.();
          return result.orders;
        }),
    };
    this.sellers.set(key, { token, revision, reader });
    return reader;
  }

  readSalesBills(
    tally: ReturnType<BillingSources['tally']>,
    endpoint: string,
    company: TallyCompany,
    ledger: string,
    from: string,
    to: string,
  ): Promise<TallySalesBill[]> {
    const key = JSON.stringify([endpoint, company.externalId, company.name, ledger, from, to]);
    const existing = this.vouchers.get(key);
    if (existing) return existing;
    const read = tally.readSalesBills(company, ledger, from, to);
    this.vouchers.set(key, read);
    return read;
  }
}
