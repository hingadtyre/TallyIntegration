import { compareRows, useListView, type ListColumn } from './useListView.js';
import { useViewer } from '../viewer.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StockItem } from '../../shared/contracts.js';
import {
  blankQuotation,
  quotationNumber,
  quotationTotal,
  linePaise,
  quoteMoney,
  type Quotation,
  type QuotationHome,
  type QuotationProfile,
  type QuotationSummary,
} from '../../shared/quotation.js';
import { errorMessage, RequestError, requestJson } from '../api.js';
import { Icon, Modal } from '../components.js';
import QuotationEditor from './QuotationEditor.js';
import QuotationProfileForm from './QuotationProfileForm.js';

const historyColumns: ListColumn<QuotationSummary>[] = [
  {
    id: 'number',
    label: 'Quotation',
    value: (row) => row.number,
    first: 'descending',
    ascending: 'Lowest number',
    descending: 'Highest number',
  },
  { id: 'party', label: 'Prepared for', value: (row) => row.party || 'General quotation' },
  { id: 'creator', label: 'Created by', value: (row) => row.createdBy },
  {
    id: 'date',
    label: 'Date',
    value: (row) => row.date,
    first: 'descending',
    ascending: 'Oldest',
    descending: 'Newest',
  },
  {
    id: 'status',
    label: 'Status',
    value: (row) => Number(row.issued),
    ascending: 'Drafts first',
    descending: 'Issued first',
  },
];

interface Preview {
  file: File;
  key?: string;
}
type Page = 'home' | 'profile' | 'edit' | 'preview';
const ignoreDirty = () => {};

export default function QuotationsScreen({
  companyId,
  items,
  onDirty = ignoreDirty,
}: {
  companyId: string;
  items: StockItem[];
  onDirty?: (value: boolean) => void;
}) {
  const viewer = useViewer();
  const [home, setHome] = useState<QuotationHome>();
  const view = useListView(
    'stockbridge.quotations.table',
    'Quotation columns',
    historyColumns,
    'number',
  );
  const { field, direction, hidden } = view;
  const history = useMemo(
    () =>
      home?.history.toSorted(
        (a, b) => compareRows(field, direction, a, b) || b.number - a.number,
      ) ?? [],
    [home?.history, field, direction],
  );
  const [quote, setQuote] = useState<Quotation>();
  const [deleting, setDeleting] = useState<QuotationSummary>();
  const [preview, setPreview] = useState<Preview>();
  const [page, setPage] = useState<Page>('home');
  const [busy, setBusy] = useState(false);
  const creation = useRef<{ id: string; copyFrom?: string } | null>(null);
  const [error, setError] = useState('');
  const command = useCallback(
    <T,>(action: string, params: object = {}) =>
      requestJson<T>('/quotations/' + action, { companyId, ...params }),
    [companyId],
  );
  const load = useCallback(async () => {
    const result = await command<QuotationHome>('home');
    setHome(result);
    setPage(viewer || result.profileVersion ? 'home' : 'profile');
  }, [command, viewer]);
  useEffect(() => {
    void load().catch((err) => setError(errorMessage(err)));
  }, [load]);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  async function showPdf(current: Quotation) {
    const result = await command<{ pdf: string; key?: string }>(
      current.issued ? 'issued-pdf' : 'preview',
      { id: current.id, version: current.version },
    );
    const bytes = Uint8Array.from(atob(result.pdf), (c) => c.charCodeAt(0));
    setPreview({
      file: new File([bytes], quotationNumber(current.number) + '.pdf', {
        type: 'application/pdf',
      }),
      key: result.key,
    });
    setQuote(current);
    setPage('preview');
  }
  async function open(id: string) {
    const current = await command<Quotation>('open', { id });
    if (current.issued) await showPdf(current);
    else {
      setQuote(current);
      setPage('edit');
    }
  }
  async function create(copyFrom?: string) {
    if (!copyFrom) {
      setQuote({
        id: crypto.randomUUID(),
        number: 0,
        version: 0,
        issued: false,
        isCreator: true,
        date: '',
        party: '',
        details: blankQuotation(home!.profile.terms),
      });
      setPage('edit');
      return;
    }
    if (!creation.current || creation.current.copyFrom !== copyFrom)
      creation.current = { id: crypto.randomUUID(), copyFrom };
    const current = await command<Quotation>('new', creation.current).catch((err: unknown) => {
      // A lost reply can be retried with the same ID unless another tab deleted that draft.
      if (err instanceof RequestError && err.status === 404) creation.current = null;
      throw err;
    });
    creation.current = null;
    setPreview(undefined);
    setQuote(current);
    setPage('edit');
  }
  async function close() {
    await load();
    setPreview(undefined);
    setQuote(undefined);
    setError('');
  }
  async function deleteDraft(draft: QuotationSummary) {
    try {
      await command('delete-draft', { id: draft.id, version: draft.version });
      setHome(
        (current) =>
          current && {
            ...current,
            history: current.history.filter((row) => row.id !== draft.id),
          },
      );
    } catch (err) {
      if (err instanceof RequestError && (err.status === 404 || err.status === 409)) await load();
      throw err;
    } finally {
      setDeleting(undefined);
    }
  }
  async function saveProfile(profile: QuotationProfile) {
    const result = await command<Pick<QuotationHome, 'profile' | 'profileVersion'>>('profile', {
      profile,
      version: home!.profileVersion,
    });
    setHome({ ...home!, ...result });
    setPage('home');
  }
  const readOnlyDraft = viewer && !quote?.isCreator;
  const amounts = readOnlyDraft && quote ? quote.details.lines.map(linePaise) : [];
  const total = readOnlyDraft && quote ? quotationTotal(quote.details) : null;
  return (
    <section className="quotations">
      <div className="page-heading">
        <h1>Quotations</h1>
        {home && page === 'home' && (
          <button
            className="button primary"
            disabled={busy || !home.profileVersion}
            onClick={() => void run(() => create())}
          >
            <Icon name="plus" />
            New quotation
          </button>
        )}
      </div>
      {error && (
        <div className="message error" role="alert">
          {error}
          {!home && (
            <button className="button secondary" onClick={() => void run(load)}>
              Retry
            </button>
          )}
        </div>
      )}
      {!home && !error && <p role="status">Loading quotations…</p>}
      {home && page === 'profile' && (
        <QuotationProfileForm
          profile={home.profile}
          onDirty={onDirty}
          onSave={saveProfile}
          onCancel={home.profileVersion ? () => setPage('home') : undefined}
        />
      )}
      {home && page === 'home' && (
        <section className="panel">
          <div className="panel-heading quote-panel-heading">
            <h2>{home.profile.name}</h2>
            {history.length > 0 && view.controls}
            {!viewer && (
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => setPage('profile')}
              >
                <Icon name="edit" />
                Edit business details
              </button>
            )}
          </div>
          {viewer && !home.profileVersion && (
            <p className="quote-business" role="status">
              Ask the owner to save business details before creating a quotation.
            </p>
          )}
          {viewer && !!home.profileVersion && (
            <details className="quote-business">
              <summary>Business details</summary>
              <p>
                {[
                  home.profile.address,
                  home.profile.phone,
                  home.profile.email,
                  home.profile.gstin,
                  home.profile.terms,
                ]
                  .filter(Boolean)
                  .join(' · ') || 'No additional business details saved.'}
              </p>
            </details>
          )}
          {!history.length ? (
            <div className="empty-state compact-empty">
              <p>Your saved drafts and issued quotations will appear here.</p>
            </div>
          ) : (
            <div className="table-scroll">
              <table className="billing-table quote-history" aria-label="Quotation history">
                <thead>
                  <tr>
                    {view.visible.map((column) => (
                      <th
                        scope="col"
                        key={column.id}
                        aria-label={column.label}
                        aria-sort={field === column ? direction : undefined}
                      >
                        {view.heading(column)}
                      </th>
                    ))}
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((row) => (
                    <tr key={row.id}>
                      <td data-label="Quotation">{quotationNumber(row.number)}</td>
                      {!hidden.includes('party') && (
                        <td data-label="Prepared for">{row.party || 'General quotation'}</td>
                      )}
                      {!hidden.includes('creator') && (
                        <td data-label="Created by">
                          <bdi>{row.createdBy ?? 'Not recorded'}</bdi>
                        </td>
                      )}
                      {!hidden.includes('date') && <td data-label="Date">{row.date}</td>}
                      {!hidden.includes('status') && (
                        <td data-label="Status">{row.issued ? 'Issued' : 'Draft'}</td>
                      )}
                      <td>
                        <div className="quote-history-actions">
                          <button
                            className="text-button"
                            disabled={busy}
                            aria-label={'Open ' + quotationNumber(row.number)}
                            onClick={() => void run(() => open(row.id))}
                          >
                            Open
                          </button>
                          {!row.issued && !viewer && (
                            <button
                              className="text-button text-danger"
                              aria-label={'Delete draft ' + quotationNumber(row.number)}
                              disabled={busy}
                              onClick={() => setDeleting(row)}
                            >
                              Delete draft
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      {deleting && !viewer && (
        <Modal
          title={'Delete draft ' + quotationNumber(deleting.number) + '?'}
          onClose={() => {
            if (!busy) setDeleting(undefined);
          }}
        >
          <p className="modal-intro">
            <strong>{deleting.party || 'General quotation'}</strong>
          </p>
          <p>
            This permanently deletes the draft and its preview. The quotation number will stay
            reserved. You cannot undo this.
          </p>
          <div className="modal-actions">
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => setDeleting(undefined)}
            >
              Keep draft
            </button>
            <button
              className="button danger"
              disabled={busy}
              onClick={() => void run(() => deleteDraft(deleting))}
            >
              Delete permanently
            </button>
          </div>
        </Modal>
      )}
      {page === 'edit' && quote && readOnlyDraft && (
        <section className="panel settings-panel">
          <h2>
            {quotationNumber(quote.number)} · {quote.party || 'General quotation'}
          </h2>
          <p>
            {[
              quote.date,
              quote.details.reference,
              quote.details.address,
              quote.details.phone,
              quote.details.gstin,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {quote.details.validUntil && <p>Valid until {quote.details.validUntil}</p>}
          <table className="billing-table">
            <thead>
              <tr>
                <th>Description</th>
                <th>Quantity</th>
                <th>Unit price (₹)</th>
                <th>{quote.details.alternatives ? 'Option price' : 'Amount'}</th>
              </tr>
            </thead>
            <tbody>
              {quote.details.lines.map((line, index) => (
                <tr key={index}>
                  <td data-label="Description">{line.description}</td>
                  <td data-label="Quantity">
                    {line.quantity} {line.unit}
                  </td>
                  {line.pricePending ? (
                    <td data-label="Price" colSpan={2}>
                      To be confirmed
                    </td>
                  ) : (
                    <>
                      <td data-label="Unit price (₹)">{line.price}</td>
                      <td data-label={quote.details.alternatives ? 'Option price' : 'Amount'}>
                        {amounts[index] === null ? '–' : quoteMoney(amounts[index]!)}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {quote.details.lines.some((line) => !line.pricePending) && <p>Prices include tax.</p>}
          {total && (
            <strong>
              {total.label} {total.paise === null ? '–' : quoteMoney(total.paise)}
            </strong>
          )}
          <p>{quote.details.terms}</p>
          <button className="button secondary" onClick={() => void run(close)}>
            Quotation history
          </button>
        </section>
      )}
      {page === 'edit' && quote && !readOnlyDraft && (
        <QuotationEditor
          key={quote.id}
          quote={quote}
          companyId={companyId}
          items={items}
          onClose={close}
          onPreview={showPdf}
          onDirty={onDirty}
        />
      )}
      {page === 'preview' && quote && preview && (
        <PdfPreview
          key={quote.id}
          quote={quote}
          preview={preview}
          busy={busy}
          onEdit={() => {
            setPreview(undefined);
            setError('');
            setPage('edit');
          }}
          onClose={() => void run(close)}
          onDuplicate={() => void run(() => create(quote.id))}
          onIssue={() =>
            void run(async () => {
              setQuote(
                await command<Quotation>('issue', {
                  id: quote.id,
                  version: quote.version,
                  key: preview.key,
                }),
              );
            })
          }
        />
      )}
    </section>
  );
}

function PdfPreview({
  quote,
  preview,
  busy,
  onEdit,
  onClose,
  onDuplicate,
  onIssue,
}: {
  quote: Quotation;
  preview: Preview;
  busy: boolean;
  onEdit: () => void;
  onClose: () => void;
  onDuplicate: () => void;
  onIssue: () => void;
}) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const objectUrl = URL.createObjectURL(preview.file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [preview.file]);
  const shareData = { files: [preview.file], title: quotationNumber(quote.number) };
  const shareSupported = typeof navigator.canShare === 'function' && navigator.canShare(shareData);
  return (
    <section className="panel settings-panel">
      <div className="quote-heading">
        <div>
          <small>{quote.issued ? 'Issued' : 'Step 3 of 3'}</small>
          <h2>{quotationNumber(quote.number)} · PDF preview</h2>
        </div>
        <button className="button secondary" disabled={busy} onClick={onClose}>
          Quotation history
        </button>
      </div>
      <div className="quote-actions">
        {quote.issued ? (
          <>
            <a className="button primary" href={url} download={preview.file.name}>
              Save PDF
            </a>
            <button
              className="button secondary"
              onClick={() => {
                try {
                  frame.current?.contentWindow?.focus();
                  frame.current?.contentWindow?.print();
                } catch {
                  window.open(url, '_blank', 'noopener');
                }
              }}
            >
              Print
            </button>
            {shareSupported && (
              <button
                className="button secondary"
                onClick={async () => {
                  try {
                    await navigator.share(shareData);
                  } catch (err) {
                    if (!(err instanceof DOMException && err.name === 'AbortError'))
                      setError('Sharing was unavailable. Save the PDF to attach it manually.');
                  }
                }}
              >
                Share
              </button>
            )}
            <button className="button secondary" disabled={busy} onClick={onDuplicate}>
              Duplicate as draft
            </button>
          </>
        ) : (
          <>
            <button className="button secondary" disabled={busy} onClick={onEdit}>
              Back to edit
            </button>
            <button className="button primary" disabled={busy} onClick={onIssue}>
              Issue quotation
            </button>
          </>
        )}
      </div>
      {error && (
        <p className="message error" role="alert">
          {error}
        </p>
      )}
      {url && (
        <>
          <iframe className="quote-preview" title="Quotation PDF" ref={frame} src={url} />
          <a className="text-button" href={url} target="_blank" rel="noreferrer">
            Open PDF in a new tab
            <Icon name="external-link" />
          </a>
        </>
      )}
    </section>
  );
}
