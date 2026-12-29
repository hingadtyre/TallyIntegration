import { useEffect, useState, type FormEvent } from 'react';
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
import { formatIndiaDay } from '../format.js';

type Scope = { host: string; companyId: string };
type Ledger = { externalId: string; name: string };
const pageSize = 50;

export function OdooOrderMatching({ shop, readOnly }: { shop: ShopSummary; readOnly: boolean }) {
  const { host, companyId } = shop;
  const scope = { host, companyId };
  const [data, setData] = useState<WebsiteOrderMatching>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [target, setTarget] = useState<WebsiteOrder>();
  const [unlink, setUnlink] = useState<WebsiteOrder>();
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [load, setLoad] = useState(0);
  const [page, setPage] = useState(1);
  useEffect(() => {
    const controller = new AbortController();
    requestJson<WebsiteOrderMatching>('/odoo/orders', { host, companyId }, controller.signal)
      .then(setData)
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [host, companyId, load]);

  async function refresh() {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      setData(await requestJson<WebsiteOrderMatching>('/odoo/refresh-orders', scope));
    } catch (cause) {
      setError(errorMessage(cause));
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
  const matches = data?.orders.filter(
    (order) =>
      (filter === 'all' || reviewed(order) === (filter === 'matched')) &&
      [order.order, order.bill?.number, ...order.lines.map((line) => line.product)]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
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
            failed={!!data?.problem}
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
            <button className="button secondary" onClick={() => void refresh()} disabled={saving}>
              <Icon name="refresh" />
              {saving ? 'Refreshing orders…' : 'Refresh orders'}
            </button>
          </div>
        )}
      </div>
      {error && !unlink && (
        <div className="message error" role="alert">
          {error}
          {!data && (
            <button
              className="button secondary"
              onClick={() => {
                setError('');
                setLoad(load + 1);
              }}
            >
              Retry orders
            </button>
          )}
        </div>
      )}
      {data?.problem && (
        <p className="message error" role="alert">
          {data.problem}
        </p>
      )}
      {!data && !error && <p role="status">Loading website orders…</p>}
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
                <option value="waiting">Awaiting bill</option>
                <option value="matched">Deduction confirmed</option>
              </select>
            </label>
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
                                : 'Map this listing in Inventory'}
                            </small>
                          </div>
                        ))}
                      </td>
                      <td data-label="Tally bill">
                        {order.bill ? (
                          <>
                            {order.bill.number} · {formatIndiaDay(order.bill.date)}
                          </>
                        ) : reviewed(order) ? (
                          'Deduction previously confirmed'
                        ) : (
                          'Awaiting bill'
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
                        {!readOnly && data.rule && !reviewed(order) && (
                          <button
                            className="button secondary compact"
                            disabled={
                              saving || order.lines.some((line) => !line.stockItem || line.deducted)
                            }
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
