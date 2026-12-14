import { useEffect, useRef, useState } from 'react';
import type { StockItem } from '../../shared/contracts.js';
import {
  blankLine,
  linePaise,
  quotationNumber,
  quoteMoney,
  type Quotation,
  type QuotationDetails,
  type QuotationLine,
} from '../../shared/quotation.js';
import { errorMessage } from '../api.js';
import { SearchablePicker } from '../SearchablePicker.js';
import { QuotationDraft } from './QuotationDraft.js';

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
  const [status, setStatus] = useState('Draft saved');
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
      if (mounted.current && !draft.dirty) {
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
    setStatus('Saving draft…');
    setError('');
    onDirty(true);
    setDetails(next);
    draft.change(next, () => void save());
  }
  function changeLine(index: number, field: keyof QuotationLine, value: string) {
    edit({
      ...details,
      lines: details.lines.map((row, i) => (i === index ? { ...row, [field]: value } : row)),
    });
  }
  function addLine(description = '', unit = '') {
    edit({ ...details, lines: [...details.lines, blankLine(description, unit)] });
  }
  function remove(index: number) {
    edit({ ...details, lines: details.lines.filter((_, i) => i !== index) });
  }
  async function leave(preview: boolean) {
    setBusy(true);
    setError('');
    try {
      await draft.flush();
      onDirty(false);
      setStatus('Draft saved');
      if (preview) await onPreview({ ...quote, version: draft.version, details: draft.details });
      else await onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const amounts = details.lines.map(linePaise);
  return (
    <section className="panel settings-panel">
      <div className="quote-heading">
        <div>
          <small>
            {quotationNumber(quote.number)} · Draft · Step {step} of 3
          </small>
          <h2>{step === 1 ? 'Select items' : 'Edit quotation'}</h2>
        </div>
        <button className="button secondary" disabled={busy} onClick={() => void leave(false)}>
          Save and close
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
              <small>Prices include tax.</small>
            </div>
            <div className="table-scroll">
              <table className="billing-table quote-lines" aria-label="Quotation items">
                <thead>
                  <tr>
                    {[
                      'Description',
                      'Quantity',
                      'Unit',
                      'Unit price (₹)',
                      details.alternatives ? 'Option price' : 'Amount',
                      '',
                    ].map((s) => (
                      <th key={s}>{s}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {details.lines.map((line, i) => (
                    <tr key={i}>
                      {(['description', 'quantity', 'unit', 'price'] as const).map((field) => (
                        <td key={field}>
                          <div className="field">
                            <input
                              aria-label={`${field} for row ${i + 1}`}
                              maxLength={field === 'price' || field === 'quantity' ? 12 : 2000}
                              inputMode={
                                field === 'quantity' || field === 'price' ? 'decimal' : 'text'
                              }
                              value={line[field]}
                              onChange={(e) => changeLine(i, field, e.target.value)}
                            />
                          </div>
                        </td>
                      ))}
                      <td>{amounts[i] === null ? '–' : quoteMoney(amounts[i]!)}</td>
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
              {!details.alternatives && (
                <strong>
                  Grand total{' '}
                  {amounts.includes(null)
                    ? '–'
                    : quoteMoney(amounts.reduce<number>((a, b) => a + (b ?? 0), 0))}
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
              <button className="button primary" onClick={() => void leave(true)}>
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
