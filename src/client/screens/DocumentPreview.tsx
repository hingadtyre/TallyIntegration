import { useEffect, useState } from 'react';
import type { DocumentEntry } from '../../shared/documents.js';
import { Modal } from '../components.js';
import { downloadUrl, readPreview } from './document-api.js';
import { csvGrid, workbook, wordText, type Grid, type Sheet } from './document-preview-data.js';

type Preview =
  | { kind: 'pdf' | 'image'; url: string }
  | { kind: 'text'; text: string; partial: boolean; word: boolean }
  | { kind: 'grid'; grid: Grid }
  | { kind: 'workbook'; sheets: Sheet[] }
  | { kind: 'unavailable'; reason: string };

const types = new Map([
  ['pdf', 'application/pdf'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
]);
const unavailable: Preview = {
  kind: 'unavailable',
  reason: 'Preview unavailable. Download the original to open it in its application.',
};

function matchesType(type: string, header: string) {
  switch (type) {
    case 'application/pdf':
      return header.startsWith('%PDF-');
    case 'image/png':
      return header.startsWith('\x89PNG\r\n\x1a\n');
    case 'image/jpeg':
      return header.startsWith('\xff\xd8\xff');
    case 'image/gif':
      return header.startsWith('GIF87a') || header.startsWith('GIF89a');
    case 'image/webp':
      return header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP';
    default:
      return false;
  }
}

async function load(file: DocumentEntry, signal: AbortSignal): Promise<Preview> {
  const extension = file.name.split('.').at(-1)?.toLowerCase() ?? '';
  if (['txt', 'csv', 'tsv'].includes(extension)) {
    const body = await readPreview(file, 256 * 1024, signal);
    const partial = body.size < file.size;
    const text = new TextDecoder().decode(await body.arrayBuffer(), { stream: partial });
    if (text.includes('\0')) return unavailable;
    if (extension === 'txt') return { kind: 'text', text, partial, word: false };
    return { kind: 'grid', grid: csvGrid(text, partial, extension === 'tsv' ? '\t' : ',') };
  }
  const type = types.get(extension);
  if (!type && extension !== 'docx' && extension !== 'xlsx') return unavailable;
  // These bounds apply to previews only. Downloads always use the original file.
  if (file.size > (type ? 32 : 16) * 1024 * 1024)
    return {
      kind: 'unavailable',
      reason: 'This file is too large to preview. Download the original to view it.',
    };
  const body = await readPreview(file, file.size, signal);
  if (body.size !== file.size) return unavailable;
  if (extension === 'docx') return { kind: 'text', word: true, ...(await wordText(body, signal)) };
  if (extension === 'xlsx') return { kind: 'workbook', sheets: await workbook(body, signal) };
  const header = String.fromCharCode(...new Uint8Array(await body.slice(0, 12).arrayBuffer()));
  if (!type || !matchesType(type, header)) return unavailable;
  // Never use the uploaded MIME type as a frame source. Only PDFs get a frame.
  signal.throwIfAborted();
  const url = URL.createObjectURL(body.slice(0, body.size, type));
  signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
  return { kind: extension === 'pdf' ? 'pdf' : 'image', url };
}

function Table({ grid }: { grid: Grid }) {
  const columns = Array.from(
    { length: Math.max(0, ...grid.rows.map((row) => row.cells.length)) },
    (_, col) => String.fromCharCode(65 + col),
  );
  return (
    <>
      {grid.partial && (
        <p className="file-preview-note">
          Partial preview. Download the original for all rows, columns and values.
        </p>
      )}
      {grid.rows.length === 0 ? (
        <p>No rows to display.</p>
      ) : (
        <div className="file-preview-frame" tabIndex={0}>
          <table aria-label="Data preview">
            <thead>
              <tr>
                <th scope="col" aria-label="Row" />
                {columns.map((col) => (
                  <th key={col} scope="col">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {grid.rows.map(({ label, cells }, index) => (
                <tr key={index}>
                  <th scope="row">{label}</th>
                  {columns.map((col, i) => (
                    <td key={col}>{cells[i]}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function SheetPreview({ sheet }: { sheet: Sheet }) {
  const [grid, setGrid] = useState<Grid | null>();
  useEffect(() => {
    const controller = new AbortController();
    void sheet.read(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setGrid(result);
      },
      () => {
        if (!controller.signal.aborted) setGrid(null);
      },
    );
    return () => controller.abort();
  }, [sheet]);
  if (grid === undefined) return <p role="status">Opening sheet…</p>;
  if (!grid)
    return <p role="status">This sheet cannot be previewed. Download the original to view it.</p>;
  return <Table grid={grid} />;
}

function WorkbookPreview({ sheets }: { sheets: Sheet[] }) {
  const [index, setIndex] = useState(0);
  return (
    <>
      <div className="file-preview-controls">
        <label>
          Sheet
          <select value={index} onChange={(event) => setIndex(Number(event.target.value))}>
            {sheets.map((sheet, i) => (
              <option key={i} value={i}>
                {sheet.name}
              </option>
            ))}
          </select>
        </label>
        <span>Saved values only. Dates and formatting may differ.</span>
      </div>
      <SheetPreview key={index} sheet={sheets[index]} />
    </>
  );
}

export default function DocumentPreview({
  file,
  onClose,
}: {
  file: DocumentEntry;
  onClose: () => void;
}) {
  const [preview, setPreview] = useState<Preview>();
  useEffect(() => {
    const controller = new AbortController();
    void load(file, controller.signal)
      .catch(() => unavailable)
      .then((result) => {
        if (!controller.signal.aborted) setPreview(result);
      });
    return () => controller.abort();
  }, [file]);
  return (
    <Modal title={file.name} wide onClose={onClose}>
      <div className="file-preview">
        {!preview && <p role="status">Loading preview…</p>}
        {preview?.kind === 'unavailable' && <p role="status">{preview.reason}</p>}
        {preview?.kind === 'pdf' && (
          <>
            <iframe className="file-preview-pdf" title="PDF preview" src={preview.url} />
            <a href={preview.url} target="_blank" rel="noreferrer">
              Open PDF in a new tab
            </a>
          </>
        )}
        {preview?.kind === 'image' && (
          <img src={preview.url} alt={file.name} onError={() => setPreview(unavailable)} />
        )}
        {preview?.kind === 'text' && (
          <>
            {preview.word && (
              <p>Word text preview. Download the original for images and formatting.</p>
            )}
            {preview.partial && (
              <p className="file-preview-note">
                Partial preview. Download the original for the full text.
              </p>
            )}
            <pre className="file-preview-frame" tabIndex={0}>
              {preview.text || 'No text to display.'}
            </pre>
          </>
        )}
        {preview?.kind === 'grid' && <Table grid={preview.grid} />}
        {preview?.kind === 'workbook' && <WorkbookPreview sheets={preview.sheets} />}
        <div className="file-preview-actions">
          <button className="button secondary" onClick={onClose}>
            Close
          </button>
          <a className="button primary" href={downloadUrl(file)} download={file.name}>
            Download
          </a>
        </div>
      </div>
    </Modal>
  );
}
