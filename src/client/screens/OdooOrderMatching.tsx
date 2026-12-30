import { useEffect, useRef, useState, type FormEvent } from 'react';
import { saleDay } from '../../domain/sale-day.js';
import { fieldLabels, type BillField } from '../../shared/billing-contracts.js';
import type {
  ShopSummary,
  WebsiteBillChoice,
  WebsiteOrder,
  WebsiteOrderMatching,
} from '../../shared/odoo.js';
import { errorMessage, requestJson } from '../api.js';
import { CheckTime, Icon, Modal } from '../components.js';
import { indiaTimestamp } from './MarketplaceOrderLookup.js';
import { formatIndiaDay } from '../format.js';

type Scope = { host: string; companyId: string };
type Ledger = { externalId: string; name: string };
const pageSize = 50;

export function OdooOrderMatching({
  shop,
  readOnly,
  onMapProduct,
}: {
  shop: ShopSummary;
  readOnly: boolean;
  onMapProduct?: (host: string, productId: number) => void;
}) {
  const { host, companyId } = shop;
  const scope = { host, companyId };
  const [data, setData] = useState<WebsiteOrderMatching>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [readError, setReadError] = useState('');
  const [settingUp, setSettingUp] = useState(false);
  const [target, setTarget] = useState<WebsiteOrder>();
  const [unlink, setUnlink] = useState<WebsiteOrder>();
  const [filter, setFilter] = useState('all');
  const [from, setFrom] = useState('');
  const [through, setThrough] = useState('');
  const [search, setSearch] = useState('');
  const [load, setLoad] = useState(0);
  const [page, setPage] = useState(1);
  const loaded = useRef<number | undefined>(undefined);
  const editing = settingUp || !!target || !!unlink || saving;
  useEffect(() => {
    if (editing) return;
    const controller = new AbortController();
    let pending = false;
    async function read() {
      if (pending) return;
      pending = true;
      try {
        const result = await requestJson<WebsiteOrderMatching>(
          '/odoo/orders',
          { host, companyId },
          controller.signal,
        );
        if (!controller.signal.aborted) {
          loaded.current = load;
          setData(result);
          setReadError('');
        }
      } catch (cause) {
        if (!controller.signal.aborted) setReadError(errorMessage(cause));
      } finally {
        pending = false;
      }
    }
    if (loaded.current !== load) {
      void read();
    }
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void read();
    }, 30000);
    window.addEventListener('focus', read);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener('focus', read);
    };
  }, [host, companyId, load, editing]);

  async function refresh() {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      setData(await requestJson<WebsiteOrderMatching>('/odoo/refresh-orders', scope));
      setReadError('');
    } catch (cause) {
      setError(errorMessage(cause));
      setLoad((value) => value + 1);
    } finally {
      setSaving(false);
    }
  }
  async function removeMatch() {
    if (saving || !unlink?.bill) return;
    setSaving(true);
    setError('');
    try {
      setData(
        await requestJson<WebsiteOrderMatching>('/odoo/unlink-bill', {
          ...scope,
          orderKey: unlink.key,
          billId: unlink.bill.id,
        }),
      );
      setUnlink(undefined);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }
  const reviewed = (order: WebsiteOrder) =>
    !!order.bill || (order.lines.length > 0 && order.lines.every((line) => line.deducted));
  function status(order: WebsiteOrder) {
    if (order.previousBill) return 'historical';
    if (reviewed(order)) return 'matched';
    if (order.lines.some((line) => !line.stockItem && !line.deducted)) return 'mapping';
    if (order.lines.some((line) => line.deducted)) return 'partial';
    return data?.rule ? 'waiting' : 'setup';
  }
  const labels = {
    mapping: 'Mapping required',
    setup: 'Setup required',
    partial: 'Partly confirmed',
    waiting: 'Awaiting bill',
    matched: 'Deduction confirmed',
    historical: 'Previous bill only',
  };
  const terms = search.trim().toLowerCase().split(/\s+/);
  const dated = data?.orders.some((order) => order.lines.some((line) => line.createdAt));
  const matches = data?.orders.filter((order) => {
    if (filter !== 'all' && status(order) !== filter) return false;
    if (
      dated &&
      (from || through) &&
      !order.lines.some((line) => {
        if (!line.createdAt) return false;
        const day = saleDay(line.createdAt);
        return (!from || day >= from) && (!through || day <= through);
      })
    )
      return false;
    const text = [
      order.order,
      order.bill?.number,
      order.previousBill?.number,
      ...order.lines.flatMap((line) => [line.product, line.stockItem]),
    ]
      .join(' ')
      .toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const pageCount = Math.max(1, Math.ceil((matches?.length ?? 0) / pageSize));
  const currentPage = Math.min(page, pageCount);
  const offset = (currentPage - 1) * pageSize;
  return (
    <>
      <div className="page-heading heading-with-checks">
        <div>
          <h2>Website orders</h2>
          {data?.rule && (
            <p>
              {data.rule.ledgerName} · {fieldLabels[data.rule.field]}
            </p>
          )}
        </div>
        <div className="source-check-times">
          <CheckTime
            source="Odoo website orders"
            action="Last checked"
            at={data?.checked}
            format={indiaTimestamp}
            failed={!!data?.problem || !!readError}
          />
        </div>
        {!readOnly && (
          <div className="modal-actions">
            <button
              className="button secondary"
              onClick={() => setSettingUp(true)}
              disabled={!data || saving}
            >
              {data?.rule ? 'Edit bill matching setup' : 'Set up bill matching'}
            </button>
            <button
              className="button secondary"
              onClick={() => void refresh()}
              disabled={saving || !data}
            >
              <Icon name="refresh" />
              {saving && !unlink ? 'Refreshing tracked orders…' : 'Refresh tracked orders'}
            </button>
          </div>
        )}
      </div>
      {(error || readError) && !unlink && (
        <div className="message error" role="alert">
          {error || readError}
          {!data && (
            <button
              className="button secondary"
              onClick={() => {
                setError('');
                setReadError('');
                setLoad(load + 1);
              }}
            >
              Retry orders
            </button>
          )}
        </div>
      )}
      {data?.problem && !error && !readError && (
        <p className="message error" role="alert">
          {data.problem}
        </p>
      )}
      {!data && !error && !readError && <p role="status">Loading website orders…</p>}
      {data && (
        <section className="panel marketplace-listings" aria-label="Website orders">
          <div className="marketplace-filters">
            <label className="search-input">
              <Icon name="search" />
              <input
                aria-label="Search website orders"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
                placeholder="Search order, product or bill number"
              />
            </label>
            <label className="marketplace-status-filter">
              <span>Status</span>
              <select
                aria-label="Website order status"
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value);
                  setPage(1);
                }}
              >
                <option value="all">All statuses</option>
                {Object.entries(labels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {dated && (
              <div className="order-date-range">
                <label>
                  <span>Lines added from (India)</span>
                  <input
                    type="date"
                    value={from}
                    max={through}
                    onChange={(event) => {
                      setFrom(event.target.value);
                      setPage(1);
                    }}
                  />
                </label>
                <label>
                  <span>Through date (India)</span>
                  <input
                    type="date"
                    value={through}
                    min={from}
                    onChange={(event) => {
                      setThrough(event.target.value);
                      setPage(1);
                    }}
                  />
                </label>
              </div>
            )}
            {(from || through || search || filter !== 'all') && (
              <button
                className="text-button"
                onClick={() => {
                  setFrom('');
                  setThrough('');
                  setSearch('');
                  setFilter('all');
                  setPage(1);
                }}
              >
                Clear filters
              </button>
            )}
          </div>
          {matches?.length ? (
            <div className="marketplace-table-scroll">
              <table className="marketplace-table">
                <thead>
                  <tr>
                    <th>Website order</th>
                    <th>Products</th>
                    <th>Tally bill</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {matches.slice(offset, offset + pageSize).map((order) => (
                    <tr key={order.key}>
                      <td data-label="Website order">
                        <strong>{order.order}</strong>
                      </td>
                      <td data-label="Products">
                        {order.lines.map((line) => (
                          <div key={line.version}>
                            {line.units} × {line.product}
                            <br />
                            <small>
                              {line.stockItem
                                ? `${line.baseUnits} ${line.unit} · ${line.stockItem}`
                                : line.deducted
                                  ? 'Deduction confirmed'
                                  : line.productId
                                    ? 'Mapping required'
                                    : 'Refresh the shop catalogue to find this product.'}
                              {line.createdAt &&
                                ' · Added ' + formatIndiaDay(saleDay(line.createdAt))}
                            </small>
                          </div>
                        ))}
                      </td>
                      <td data-label="Tally bill">
                        {order.previousBill ? (
                          <>Previous bill {order.previousBill.number} - No current order lines</>
                        ) : order.bill ? (
                          <>
                            {order.bill.number} · {formatIndiaDay(order.bill.date)}
                          </>
                        ) : reviewed(order) ? (
                          'Deduction previously confirmed'
                        ) : (
                          labels[status(order)]
                        )}
                      </td>
                      <td data-label="Actions">
                        {!readOnly && order.bill && order.lines.length > 0 && (
                          <button
                            className="text-button"
                            disabled={saving}
                            onClick={() => {
                              setError('');
                              setUnlink(order);
                            }}
                          >
                            Remove bill match
                          </button>
                        )}
                        {!readOnly &&
                          status(order) === 'mapping' &&
                          onMapProduct &&
                          order.lines.map((line) =>
                            !line.stockItem && !line.deducted && line.productId ? (
                              <button
                                className="text-button"
                                key={line.version}
                                disabled={saving}
                                onClick={() => onMapProduct(host, line.productId!)}
                              >
                                Map {line.product} in Inventory
                              </button>
                            ) : null,
                          )}
                        {!readOnly && status(order) === 'setup' && (
                          <button
                            className="text-button"
                            disabled={saving}
                            onClick={() => setSettingUp(true)}
                          >
                            Set up matching
                          </button>
                        )}
                        {status(order) === 'partial' && (
                          <div>
                            <small>Review remaining deductions in Inventory.</small>
                            {!readOnly &&
                              onMapProduct &&
                              order.lines.map((line) =>
                                line.productId && !line.deducted ? (
                                  <button
                                    key={line.version}
                                    className="text-button"
                                    disabled={saving}
                                    onClick={() => onMapProduct(host, line.productId!)}
                                  >
                                    Review {line.product} in Inventory
                                  </button>
                                ) : null,
                              )}
                          </div>
                        )}
                        {!readOnly && status(order) === 'waiting' && (
                          <button
                            className="button secondary compact"
                            disabled={saving}
                            onClick={() => setTarget(order)}
                          >
                            Find Tally bill
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="marketplace-loading">No website orders match this view.</p>
          )}
          {pageCount > 1 && (
            <nav className="table-footer" aria-label="Website order pages">
              <button
                className="button secondary"
                disabled={currentPage <= 1}
                onClick={() => setPage(currentPage - 1)}
              >
                Previous
              </button>
              <span>
                Page {currentPage} of {pageCount}
              </span>
              <button
                className="button secondary"
                disabled={currentPage >= pageCount}
                onClick={() => setPage(currentPage + 1)}
              >
                Next
              </button>
            </nav>
          )}
        </section>
      )}
      {settingUp && (
        <WebsiteBillSetup
          scope={scope}
          rule={data?.rule}
          onClose={() => setSettingUp(false)}
          onSaved={(value) => {
            setData(value);
            setSettingUp(false);
          }}
        />
      )}
      {target && data?.rule && (
        <WebsiteBillFinder
          scope={scope}
          order={target}
          rule={data.rule}
          onClose={() => setTarget(undefined)}
          onSaved={(value) => {
            setData(value);
            setTarget(undefined);
          }}
        />
      )}
      {unlink?.bill && (
        <Modal
          title="Remove bill match"
          onClose={() => {
            if (!saving) {
              setError('');
              setUnlink(undefined);
            }
          }}
        >
          <p>
            Remove Tally bill {unlink.bill.number} from website order {unlink.order} and restore its
            stock reservation.
          </p>
          {error && (
            <p className="message error" role="alert">
              {error}
            </p>
          )}
          <div className="modal-actions">
            <button
              className="button secondary"
              disabled={saving}
              onClick={() => {
                setError('');
                setUnlink(undefined);
              }}
            >
              Cancel
            </button>
            <button className="button primary" disabled={saving} onClick={() => void removeMatch()}>
              {saving ? 'Removing match…' : 'Remove match'}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

function WebsiteBillSetup({
  scope,
  rule,
  onClose,
  onSaved,
}: {
  scope: Scope;
  rule?: WebsiteOrderMatching['rule'];
  onClose: () => void;
  onSaved: (matching: WebsiteOrderMatching) => void;
}) {
  const { companyId, host } = scope;
  const [ledgers, setLedgers] = useState<Ledger[]>();
  const [ledgerId, setLedger] = useState(rule?.ledgerId ?? '');
  const [field, setField] = useState<BillField>(rule?.field ?? 'reference');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    requestJson<Ledger[]>('/odoo/bill-ledgers', { host, companyId }, controller.signal)
      .then(setLedgers)
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [host, companyId]);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !ledgerId) return;
    setBusy(true);
    setError('');
    try {
      onSaved(await requestJson('/odoo/save-bill-rule', { ...scope, ledgerId, field }));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Set up Odoo bill matching"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form onSubmit={(event) => void save(event)}>
        <p>Choose the sales ledger and where you record the website order number in Tally.</p>
        {!ledgers && !error && <p role="status">Reading Tally ledgers…</p>}
        <label className="field">
          Tally ledger
          <select
            value={ledgerId}
            required
            disabled={!ledgers || busy}
            onChange={(event) => setLedger(event.target.value)}
          >
            <option value="">Choose ledger</option>
            {ledgers?.map((ledger) => (
              <option key={ledger.externalId} value={ledger.externalId}>
                {ledger.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Tally reference field
          <select
            value={field}
            disabled={busy}
            onChange={(event) => setField(event.target.value as BillField)}
          >
            {Object.entries(fieldLabels).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {error && (
          <p className="message error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button className="button primary" disabled={!ledgerId || busy}>
            Save setup
          </button>
        </div>
      </form>
    </Modal>
  );
}

function WebsiteBillFinder({
  scope,
  order,
  rule,
  onClose,
  onSaved,
}: {
  scope: Scope;
  order: WebsiteOrder;
  rule: NonNullable<WebsiteOrderMatching['rule']>;
  onClose: () => void;
  onSaved: (matching: WebsiteOrderMatching) => void;
}) {
  const [fromDay, setFromDay] = useState(() =>
    saleDay(new Date(Date.now() - 29 * 86_400_000).toISOString()),
  );
  const [toDay, setToDay] = useState(() => saleDay(new Date().toISOString()));
  const [billNumber, setBillNumber] = useState('');
  const [bills, setBills] = useState<WebsiteBillChoice[]>();
  const [selected, select] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const bill = bills?.find((choice) => choice.id === selected);
  const query = { ...scope, orderKey: order.key, fromDay, toDay, billNumber };
  function reset() {
    select('');
    setBills(undefined);
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    reset();
    setError('');
    setBusy('search');
    try {
      const choices = await requestJson<WebsiteBillChoice[]>('/odoo/find-bill', query);
      setBills(choices);
      if (choices.length === 1 && choices[0].review) select(choices[0].id);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy('');
    }
  }
  async function confirm() {
    if (!bill?.review || busy) return;
    setError('');
    setBusy('confirm');
    try {
      onSaved(
        await requestJson('/odoo/confirm-bill', { ...query, billId: bill.id, review: bill.review }),
      );
    } catch (cause) {
      setError(errorMessage(cause));
      reset();
    } finally {
      setBusy('');
    }
  }
  return (
    <Modal
      title="Find Tally bill"
      wide
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <p>
        Website order <strong>{order.order}</strong> · {rule.ledgerName}
      </p>
      <form onSubmit={(event) => void submit(event)}>
        <label className="field">
          Tally bill number
          <input
            value={billNumber}
            disabled={!!busy}
            required={rule.field === 'manual'}
            placeholder={
              rule.field === 'manual'
                ? 'Enter bill number'
                : 'Leave blank to search by order reference'
            }
            onChange={(event) => {
              setBillNumber(event.target.value);
              reset();
            }}
          />
        </label>
        <label className="field">
          Bills from
          <input
            type="date"
            required
            disabled={!!busy}
            value={fromDay}
            onChange={(event) => {
              setFromDay(event.target.value);
              reset();
            }}
          />
        </label>
        <label className="field">
          Bills through
          <input
            type="date"
            required
            disabled={!!busy}
            value={toDay}
            onChange={(event) => {
              setToDay(event.target.value);
              reset();
            }}
          />
        </label>
        <button className="button secondary" disabled={!!busy}>
          {busy === 'search' ? 'Searching…' : 'Search Tally bills'}
        </button>
      </form>
      {error && (
        <p className="message error" role="alert">
          {error}
        </p>
      )}
      {bills?.length === 0 && (
        <p role="status">No bills found. Check the number, reference or dates.</p>
      )}
      {!!bills?.length && (
        <fieldset disabled={!!busy}>
          <legend>Review the voucher</legend>
          {bills.map((choice) => (
            <label className="field" key={choice.id}>
              <span>
                <input
                  type="radio"
                  name="website-bill"
                  checked={selected === choice.id}
                  disabled={!choice.review}
                  onChange={() => select(choice.id)}
                />{' '}
                {choice.number} · {formatIndiaDay(choice.date)}
              </span>
              <small>{choice.reference || 'No recorded reference'}</small>
              {choice.lines.map((line) => (
                <small key={line.item}>
                  {line.quantity} {line.unit} · {line.item}
                </small>
              ))}
              {choice.issue && <small>{choice.issue}</small>}
            </label>
          ))}
        </fieldset>
      )}
      <div className="modal-actions">
        <button
          className="button primary"
          disabled={!bill?.review || !!busy}
          onClick={() => void confirm()}
        >
          {busy === 'confirm' ? 'Verifying Tally stock…' : 'Confirm match and release reservation'}
        </button>
      </div>
    </Modal>
  );
}
