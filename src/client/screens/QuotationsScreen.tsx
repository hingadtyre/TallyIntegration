import { useViewer } from '../viewer.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { StockItem } from '../../shared/contracts.js';
import {
  quotationNumber,
  linePaise,
  quoteMoney,
  type Quotation,
  type QuotationHome,
  type QuotationProfile,
} from '../../shared/quotation.js';
import { errorMessage, requestJson } from '../api.js';
import { Icon } from '../components.js';
import QuotationEditor from './QuotationEditor.js';
import QuotationProfileForm from './QuotationProfileForm.js';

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
  const [quote, setQuote] = useState<Quotation>();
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
    if (!creation.current || creation.current.copyFrom !== copyFrom)
      creation.current = { id: crypto.randomUUID(), copyFrom };
    const current = await command<Quotation>('new', creation.current);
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
  async function saveProfile(profile: QuotationProfile) {
    const result = await command<Pick<QuotationHome, 'profile' | 'profileVersion'>>('profile', {
      profile,
      version: home!.profileVersion,
    });
    setHome({ ...home!, ...result });
    setPage('home');
  }
  const amounts = viewer && quote ? quote.details.lines.map(linePaise) : [];
  return (
    <section className="quotations">
      <div className="page-heading">
        <h1>Quotations</h1>
        {home && page === 'home' && (
          <button
            className="button primary"
            disabled={busy || viewer}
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
          <div className="panel-heading">
            <h2>{home.profile.name}</h2>
            <button
              className="button secondary"
              disabled={busy || viewer}
              onClick={() => setPage('profile')}
            >
              <Icon name="edit" />
              Edit business details
            </button>
          </div>
          {viewer && (
            <details>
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
          {!home.history.length ? (
            <div className="empty-state compact-empty">
              <p>Your saved drafts and issued quotations will appear here.</p>
            </div>
          ) : (
            <div className="table-scroll">
              <table className="billing-table" aria-label="Quotation history">
                <thead>
                  <tr>
                    <th>Quotation</th>
                    <th>Prepared for</th>
                    <th>Date</th>
                    <th>Status</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {home.history.map((row) => (
                    <tr key={row.id}>
                      <td>{quotationNumber(row.number)}</td>
                      <td>{row.party || 'General quotation'}</td>
                      <td>{row.date}</td>
                      <td>{row.issued ? 'Issued' : 'Draft'}</td>
                      <td>
                        <button
                          className="text-button"
                          disabled={busy}
                          aria-label={'Open ' + quotationNumber(row.number)}
                          onClick={() => void run(() => open(row.id))}
                        >
                          Open
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      {page === 'edit' && quote && viewer && (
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
                  <td>{line.description}</td>
                  <td>
                    {line.quantity} {line.unit}
                  </td>
                  <td>{line.price}</td>
                  <td>{amounts[index] === null ? '–' : quoteMoney(amounts[index]!)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>Prices include tax.</p>
          {!quote.details.alternatives && (
            <strong>
              Grand total{' '}
              {amounts.includes(null)
                ? '–'
                : quoteMoney(amounts.reduce<number>((a, b) => a + (b ?? 0), 0))}
            </strong>
          )}
          <p>{quote.details.terms}</p>
          <button className="button secondary" onClick={() => void run(close)}>
            Quotation history
          </button>
        </section>
      )}
      {page === 'edit' && quote && !viewer && (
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
  const viewer = useViewer();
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
            <button className="button secondary" disabled={busy || viewer} onClick={onDuplicate}>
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
