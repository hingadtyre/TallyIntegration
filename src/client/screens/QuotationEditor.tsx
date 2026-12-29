import { useEffect, useRef, useState } from 'react';
import type { StockItem } from '../../shared/contracts.js';
import {
  blankLine,
  linePaise,
  quotationNumber,
  quotationTotal,
  quoteMoney,
  type Quotation,
  type QuotationDetails,
  type QuotationLine,
} from '../../shared/quotation.js';
import { errorMessage } from '../api.js';
import { SearchablePicker } from '../SearchablePicker.js';
import { QuotationDraft } from './QuotationDraft.js';

const lineFields = [
  ['description', 'Description'],
  ['quantity', 'Quantity'],
  ['unit', 'Unit'],
  ['price', 'Unit price (₹)'],
] as const;

function lineAmount(line: QuotationLine) {
  if (line.pricePending) return 'To be confirmed';
  const amount = linePaise(line);
  return amount === null ? '–' : quoteMoney(amount);
}

export default function QuotationEditor({
  companyId,
  quote,
  items,
  onPreview,
  onClose,
  onDirty,
}: {
  companyId: string;
  quote: Quotation;
  items: StockItem[];
  onPreview: (quote: Quotation) => Promise<void>;
  onClose: () => Promise<void>;
  onDirty: (value: boolean) => void;
}) {
  const [draft] = useState(() => new QuotationDraft(companyId, quote));
  const [details, setDetails] = useState(draft.details);
  const [step, setStep] = useState(details.lines.length ? 2 : 1);
  const [busy, setBusy] = useState(false);
  const hint = 'Add an item or enter a description to save and assign a quotation number.';
  const [status, setStatus] = useState(quote.number ? 'Draft saved' : hint);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    function beforeUnload(e: BeforeUnloadEvent) {
      if (draft.dirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      mounted.current = false;
      window.removeEventListener('beforeunload', beforeUnload);
      onDirty(false);
    };
  }, [draft, onDirty]);
  async function save() {
    try {
      await draft.flush();
      if (mounted.current && draft.quote.number && !draft.dirty) {
        setStatus('Draft saved');
        onDirty(false);
        setError('');
      }
    } catch (err) {
      setError(errorMessage(err));
      setStatus('Draft has unsaved changes');
    }
  }
  function edit(next: QuotationDetails) {
    draft.change(next, () => void save());
    setStatus(draft.canSave ? 'Saving draft…' : hint);
    setError('');
    onDirty(draft.dirty);
    setDetails(next);
  }
  function changeLine(index: number, changes: Partial<QuotationLine>) {
    edit({
      ...details,
      lines: details.lines.map((row, i) => (i === index ? { ...row, ...changes } : row)),
    });
  }
  function addLine(description = '', unit = '') {
    edit({ ...details, lines: [...details.lines, blankLine(description, unit)] });
  }
  function remove(index: number) {
    edit({ ...details, lines: details.lines.filter((_, i) => i !== index) });
  }
  async function leave(preview: boolean) {
    if (
      !draft.canSave &&
      draft.dirty &&
      !window.confirm('No item description yet. Discard these unsaved details?')
    )
      return;
    setBusy(true);
    setError('');
    try {
      await draft.flush();
      onDirty(false);
      setStatus('Draft saved');
      if (preview)
        await onPreview({ ...draft.quote, version: draft.version, details: draft.details });
      else await onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const amountLabel = details.alternatives ? 'Option price' : 'Amount';
  const total = quotationTotal(details);
  return (
    <section className="panel settings-panel">
      <div className="quote-heading">
        <div>
          <small>
            {draft.quote.number
              ? quotationNumber(draft.quote.number) + ' · Draft'
              : 'New quotation'}{' '}
            · Step {step} of 3
          </small>
          <h2>{step === 1 ? 'Select items' : 'Edit quotation'}</h2>
        </div>
        <button className="button secondary" disabled={busy} onClick={() => void leave(false)}>
          {draft.canSave ? 'Save and close' : 'Close'}
        </button>
      </div>
      {error && (
        <p className="message error" role="alert">
          {error}{' '}
          {draft.dirty && (
            <button className="text-button" onClick={() => void save()}>
              Retry save
            </button>
          )}
        </p>
      )}
      <fieldset disabled={busy} className="quote-body">
        {step === 1 ? (
          <>
            <SearchablePicker
              label="Tally stock item"
              placeholder="Search saved Tally items"
              options={items}
              getId={(i) => i.id}
              getLabel={(i) => [i.name, i.unit, i.externalId].filter(Boolean).join(' · ')}
              pageSize={30}
              emptyMessage="No matching saved items. You can enter a row manually."
              onSelect={(id) => {
                const item = items.find((i) => i.id === id);
                if (item) addLine(item.name, item.unit);
              }}
              disabled={details.lines.length >= 200}
            />
            {!!details.lines.length && (
              <ul className="quote-selected">
                {details.lines.map((line, i) => (
                  <li key={i}>
                    {line.description || 'Manual item'}{' '}
                    <button
                      className="text-button"
                      aria-label={`Remove item ${i + 1}`}
                      onClick={() => remove(i)}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="quote-actions">
              <button
                className="button secondary"
                onClick={() => {
                  addLine();
                  setStep(2);
                }}
                disabled={details.lines.length >= 200}
              >
                Add a manual row
              </button>
              <button
                className="button primary"
                disabled={!details.lines.length}
                onClick={() => setStep(2)}
              >
                Next: enter prices
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="quote-fields">
              <label className="field">
                <span>Prepared for (optional)</span>
                <input
                  maxLength={2000}
                  value={details.party}
                  onChange={(e) => edit({ ...details, party: e.target.value })}
                />
              </label>
              <label className="field">
                <span>Valid until (optional)</span>
                <input
                  type="date"
                  value={details.validUntil}
                  onChange={(e) => edit({ ...details, validUntil: e.target.value })}
                />
              </label>
            </div>
            <details>
              <summary>Additional party details</summary>
              <div className="quote-fields">
                {(
                  [
                    ['address', 'Party address'],
                    ['phone', 'Party phone'],
                    ['gstin', 'Party GSTIN'],
                    ['reference', 'Reference'],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="field">
                    <span>{label}</span>
                    <input
                      maxLength={2000}
                      value={details[key]}
                      onChange={(e) => edit({ ...details, [key]: e.target.value })}
                    />
                  </label>
                ))}
              </div>
            </details>
            <div className="quote-mode">
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={details.alternatives}
                  onChange={(e) => edit({ ...details, alternatives: e.target.checked })}
                />{' '}
                Show as alternatives
              </label>
              {details.lines.some((line) => !line.pricePending) && (
                <small>Prices include tax.</small>
              )}
            </div>
            <div className="table-scroll">
              <table className="billing-table quote-lines" aria-label="Quotation items">
                <thead>
                  <tr>
                    {lineFields.map(([field, label]) => (
                      <th key={field}>{label}</th>
                    ))}
                    <th>{amountLabel}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {details.lines.map((line, i) => (
                    <tr key={i}>
                      {lineFields.map(([field, label]) => (
                        <td key={field} data-label={label}>
                          <div className="field">
                            <input
                              aria-label={`${field} for row ${i + 1}`}
                              maxLength={field === 'price' || field === 'quantity' ? 12 : 2000}
                              inputMode={
                                field === 'quantity' || field === 'price' ? 'decimal' : 'text'
                              }
                              disabled={field === 'price' && line.pricePending}
                              value={line[field]}
                              onChange={(e) => changeLine(i, { [field]: e.target.value })}
                            />
                          </div>
                          {field === 'price' && (
                            <label className="checkbox-label quote-pending">
                              <input
                                type="checkbox"
                                aria-label={`Price to be confirmed for row ${i + 1}`}
                                checked={!!line.pricePending}
                                onChange={(e) =>
                                  changeLine(i, {
                                    price: '',
                                    pricePending: e.target.checked || undefined,
                                  })
                                }
                              />
                              Price to be confirmed
                            </label>
                          )}
                        </td>
                      ))}
                      <td data-label={amountLabel}>{lineAmount(line)}</td>
                      <td>
                        <button
                          className="text-button"
                          aria-label={`Remove row ${i + 1}`}
                          onClick={() => remove(i)}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="quote-heading">
              <button
                className="button secondary compact"
                disabled={details.lines.length >= 200}
                onClick={() => addLine()}
              >
                Add row
              </button>
              {total && (
                <strong>
                  {total.label} {total.paise === null ? '–' : quoteMoney(total.paise)}
                </strong>
              )}
            </div>
            <label className="field">
              <span>Terms (optional)</span>
              <textarea
                maxLength={2000}
                value={details.terms}
                onChange={(e) => edit({ ...details, terms: e.target.value })}
              />
            </label>
            <div className="quote-actions">
              <button className="button secondary" onClick={() => setStep(1)}>
                Back to items
              </button>
              <button
                className="button primary"
                disabled={!draft.canSave}
                onClick={() => void leave(true)}
              >
                Preview PDF
              </button>
            </div>
          </>
        )}
      </fieldset>
      <small role="status">{status}</small>
    </section>
  );
}
