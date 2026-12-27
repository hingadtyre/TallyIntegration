import { compareRows, useListView, type ListColumn } from './useListView.js';
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DOCUMENT_EXTENSIONS,
  type DocumentEntry,
  type DocumentLibrary,
} from '../../shared/documents.js';
import { errorMessage } from '../api.js';
import { Icon, Modal } from '../components.js';
import { formatDateTime, formatIndiaDay } from '../format.js';
import { useViewer } from '../viewer.js';
import { downloadUrl, loadLibrary, uploadFile } from './document-api.js';
import DocumentPreview from './DocumentPreview.js';
import {
  DocumentActionDialog,
  folderPath,
  pathLabel,
  UploadDialog,
  UploadReceipt,
  type DocumentAction,
  type UploadProgress,
  type UploadResult,
} from './DocumentsActions.js';

const layoutKey = 'stockbridge.documents.layout';
type Layout = 'details' | 'icons';
function initialLayout(): Layout {
  try {
    return window.localStorage.getItem(layoutKey) === 'icons' ? 'icons' : 'details';
  } catch {
    return 'details';
  }
}

function sizeLabel(bytes: number) {
  if (bytes < 1000) return bytes + ' B';
  const unit = bytes < 1_000_000 ? 1000 : 1_000_000;
  return Number((bytes / unit).toFixed(2)) + (unit === 1000 ? ' KB' : ' MB');
}
function typeLabel(item: DocumentEntry) {
  return item.kind === 'folder'
    ? 'Folder'
    : item.name.slice(item.name.lastIndexOf('.') + 1).toUpperCase();
}

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const documentColumns: ListColumn<DocumentEntry>[] = [
  { id: 'name', label: 'Name', value: (item) => item.name },
  { id: 'creator', label: 'Created by', value: (item) => item.createdBy },
  {
    id: 'date',
    label: 'Date added',
    value: (item) => item.createdAt,
    first: 'descending',
    ascending: 'Oldest',
    descending: 'Newest',
  },
  { id: 'type', label: 'Type', value: typeLabel },
  {
    id: 'size',
    label: 'Size',
    value: (item) => (item.kind === 'folder' ? null : item.size),
    first: 'descending',
    ascending: 'Smallest',
    descending: 'Largest',
  },
];
const columnWidths: Record<string, string> = {
  name: 'minmax(0, 1fr)',
  creator: 'minmax(112px, 16%)',
  date: '112px',
  type: '64px',
  size: '76px',
};

function DocumentIcon({ kind }: { kind: string }) {
  if (kind === 'Folder')
    return (
      <svg className="docs-icon" viewBox="0 0 48 48" aria-hidden="true">
        <path fill="#CE8D28" d="M2 12a5 5 0 0 1 5-5h13l6 6h15a5 5 0 0 1 5 5v17H2z" />
        <path fill="#FFF3CD" d="M7 15h34v13H7z" />
        <rect x="2" y="18" width="44" height="23" rx="5" fill="#F1BB56" />
      </svg>
    );
  return (
    <svg className="docs-icon" data-kind={kind} viewBox="0 0 48 48" aria-hidden="true">
      <path
        d="M10 6a3 3 0 0 1 3-3h16l11 11v28a3 3 0 0 1-3 3H13a3 3 0 0 1-3-3z"
        fill="currentColor"
        fillOpacity=".09"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M29 3v11h11"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="currentColor"
        fillOpacity=".15"
      />
      <rect x="3" y="20" width="40" height="18" rx="3" fill="currentColor" />
      <text x="23" y="33" textAnchor="middle" fontSize="11" fontWeight="600" fill="white">
        {kind}
      </text>
    </svg>
  );
}

const managementActions = [
  { type: 'rename', label: 'Rename', icon: <Icon name="edit" /> },
  {
    type: 'move',
    label: 'Move',
    icon: (
      <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M2 5h8l2 3h10v12H2zM8 14h8m-3-3 3 3-3 3" />
      </svg>
    ),
  },
  {
    type: 'delete',
    label: 'Delete',
    icon: (
      <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3 6h18m-15 0 1 15h10l1-15M9 6V3h6v3m-5 4v7m4-7v7" />
      </svg>
    ),
  },
] as const;

function EntryActions({
  item,
  disabled,
  edit,
}: {
  item: DocumentEntry;
  disabled: boolean;
  edit: (action: DocumentAction) => void;
}) {
  const viewer = useViewer();
  const [showMore, setShowMore] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  function actions(inDialog: boolean) {
    return managementActions.map(({ type, label, icon }) => (
      <button
        key={type}
        className={
          (inDialog ? 'docs-command' : 'icon-button') + (type === 'delete' ? ' docs-remove' : '')
        }
        disabled={disabled}
        aria-label={inDialog ? undefined : label + ' ' + item.name}
        title={inDialog ? undefined : label}
        onClick={() => {
          setShowMore(false);
          edit({ type, entry: item });
        }}
      >
        {icon}
        {inDialog && label}
      </button>
    ));
  }
  return (
    <div className="docs-actions">
      {item.kind === 'file' && (
        <a
          className="icon-button"
          href={downloadUrl(item)}
          download={item.name}
          aria-label={'Download ' + item.name}
          title="Download"
        >
          <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" />
          </svg>
        </a>
      )}
      {!viewer && (
        <>
          <div className="docs-direct-actions">{actions(false)}</div>
          <button
            ref={trigger}
            className="icon-button docs-more-trigger"
            disabled={disabled}
            aria-label={'More actions for ' + item.name}
            aria-haspopup="dialog"
            title="More actions"
            onClick={() => setShowMore(true)}
          >
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="4" cy="12" r="1.25" fill="currentColor" />
              <circle cx="12" cy="12" r="1.25" fill="currentColor" />
              <circle cx="20" cy="12" r="1.25" fill="currentColor" />
            </svg>
          </button>
          {showMore && (
            <Modal
              title={item.name}
              onClose={() => {
                setShowMore(false);
                queueMicrotask(() => trigger.current?.focus());
              }}
            >
              <div className="docs-action-menu">{actions(true)}</div>
            </Modal>
          )}
        </>
      )}
    </div>
  );
}

export default function DocumentsScreen() {
  const viewer = useViewer();
  const picker = useRef<HTMLInputElement>(null);
  const [library, setLibrary] = useState<DocumentLibrary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [folderId, setFolderId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const view = useListView(
    'stockbridge.documents.table',
    'Document columns',
    documentColumns,
    'date',
  );
  const { field, direction, hidden } = view;
  const grid = [
    ...view.visible.map((column) => columnWidths[column.id]),
    viewer ? '72px' : '160px',
  ].join(' ');
  const [layout, setLayout] = useState(initialLayout);
  const [visible, setVisible] = useState(60);
  const [action, setAction] = useState<DocumentAction>();
  const [preview, setPreview] = useState<DocumentEntry>();
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<UploadProgress>();
  const [results, setResults] = useState<UploadResult[]>([]);
  const active = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await loadLibrary();
      setLibrary(next);
      setFolderId((current) => (next.entries.some((item) => item.id === current) ? current : null));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
    return () => active.current?.abort();
  }, [refresh]);

  const folders = useMemo(
    () =>
      new Map(
        library?.entries.filter((item) => item.kind === 'folder').map((item) => [item.id, item]),
      ),
    [library],
  );
  const parts = folderPath(folders, folderId);
  const search = query.trim().toLowerCase();
  const items = useMemo(
    () =>
      (library?.entries ?? [])
        .filter((item) =>
          search ? item.name.toLowerCase().includes(search) : item.parentId === folderId,
        )
        .sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
          return compareRows(field, direction, a, b) || names.compare(a.name, b.name);
        }),
    [library, search, folderId, field, direction],
  );

  function openFolder(id: string | null) {
    setFolderId(id);
    setQuery('');
    setVisible(60);
  }
  function selectLayout(value: Layout) {
    setLayout(value);
    try {
      window.localStorage.setItem(layoutKey, value);
    } catch {
      // The selected view still works when browser storage is disabled.
    }
  }

  async function upload(files: File[]) {
    if (!library || active.current || loading || !files.length) return;
    const controller = new AbortController();
    active.current = controller;
    setResults([]);
    openFolder(folderId);
    const completed: UploadResult[] = [];
    for (const [index, file] of files.entries()) {
      const update = (sent: number) =>
        setProgress({
          controller,
          name: file.name,
          size: file.size,
          sent,
          index: index + 1,
          count: files.length,
        });
      if (!controller.signal.aborted) {
        update(0);
        try {
          const saved = await uploadFile(folderId, file, update, controller.signal);
          completed.push({ name: file.name, savedAs: saved.name });
          continue;
        } catch (err) {
          if (!controller.signal.aborted) {
            completed.push({ name: file.name, error: errorMessage(err) });
            continue;
          }
        }
      }
      completed.push({ name: file.name, error: 'Cancelled' });
    }
    setResults(completed);
    active.current = null;
    setProgress(undefined);
    await refresh();
  }

  const canDrop = library && !loading && !action && !preview && !progress;
  return (
    <section
      className={'documents' + (dragging ? ' docs-drop' : '')}
      onDragOver={(event) => {
        event.preventDefault();
        if (canDrop && event.dataTransfer.types.includes('Files')) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (canDrop) void upload(Array.from(event.dataTransfer.files));
      }}
    >
      <div className="page-heading">
        <div>
          <h1>Documents</h1>
          {library && (
            <div className="docs-storage">
              <meter
                aria-label="Storage used"
                min={0}
                value={library.used}
                max={library.limit}
                high={library.limit * 0.9}
                optimum={0}
              />
              <span>
                {sizeLabel(library.used)} of {sizeLabel(library.limit)} used
              </span>
            </div>
          )}
        </div>
        <div className="docs-tools">
          <button
            className="button secondary"
            disabled={!library || loading}
            onClick={() => setAction({ type: 'create', parentId: folderId })}
          >
            <Icon name="plus" /> New folder
          </button>
          <button
            className="button primary"
            disabled={!library || loading}
            onClick={() => picker.current?.click()}
          >
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 16V3M7 8l5-5 5 5M4 15v5h16v-5" />
            </svg>
            Upload files
          </button>
          <input
            hidden
            ref={picker}
            type="file"
            multiple
            accept={DOCUMENT_EXTENSIONS.join(',')}
            aria-label="Choose files"
            onChange={(event) => {
              void upload(Array.from(event.target.files ?? []));
              event.target.value = '';
            }}
          />
        </div>
      </div>
      {results.length > 0 && <UploadReceipt results={results} close={() => setResults([])} />}
      {error && (
        <div className="message error" role="alert">
          <span>{error}</span>
          <button className="text-button" onClick={() => void refresh()}>
            Retry
          </button>
        </div>
      )}
      {!library && loading && <p role="status">Loading documents…</p>}
      {library && (
        <div className="panel docs-panel" aria-busy={loading}>
          <div className="docs-filters" data-layout={layout}>
            <div className="search-input">
              <Icon name="search" />
              <input
                type="search"
                aria-label="Search all documents"
                placeholder="Search files and folders"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setVisible(60);
                }}
              />
            </div>
            {view.controls}
            <div className="docs-layout" role="group" aria-label="Layout">
              <button
                aria-label="Large icons"
                title="Large icons"
                aria-pressed={layout === 'icons'}
                onClick={() => selectLayout('icons')}
              >
                <Icon name="inventory" /> <span>Large icons</span>
              </button>
              <button
                aria-label="Details"
                title="Details"
                aria-pressed={layout === 'details'}
                onClick={() => selectLayout('details')}
              >
                <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M3 5h1m5 0h12M3 12h1m5 0h12M3 19h1m5 0h12" />
                </svg>
                <span>Details</span>
              </button>
            </div>
            <button
              className="icon-button"
              disabled={loading}
              aria-label="Refresh documents"
              title="Refresh documents"
              onClick={() => void refresh()}
            >
              <Icon name="refresh" className={loading ? 'spin' : ''} />
            </button>
          </div>
          <div className="docs-location">
            <nav aria-label="Folder path">
              <button
                className="text-button"
                aria-current={!folderId ? 'page' : undefined}
                onClick={() => openFolder(null)}
              >
                All documents
              </button>
              {parts.map((entry) => (
                <span key={entry.id}>
                  <Icon name="chevron" />
                  <button
                    className="text-button"
                    aria-current={folderId === entry.id ? 'page' : undefined}
                    onClick={() => openFolder(entry.id)}
                  >
                    {entry.name}
                  </button>
                </span>
              ))}
            </nav>
            <span role="status">
              {items.length}{' '}
              {search
                ? (items.length === 1 ? 'result' : 'results') + ' across all folders'
                : items.length === 1
                  ? 'item'
                  : 'items'}
            </span>
          </div>
          {items.length > 0 ? (
            <div className={'docs-' + layout} style={{ '--docs-columns': grid } as CSSProperties}>
              {layout === 'details' && (
                <div className="docs-columns">
                  {view.visible.map((column) =>
                    column.id === 'size' ? (
                      <div className="docs-size-heading" key={column.id}>
                        {view.heading(column)}
                      </div>
                    ) : (
                      view.heading(column)
                    ),
                  )}
                  <span>Actions</span>
                </div>
              )}
              <ul aria-label="Files and folders">
                {items.slice(0, visible).map((item) => {
                  const folder = item.kind === 'folder';
                  return (
                    <li key={item.id} className="docs-item">
                      <div className="docs-name">
                        <button
                          className="text-button"
                          title={item.name}
                          aria-label={(folder ? 'Open ' : 'View ') + item.name}
                          onClick={() => (folder ? openFolder(item.id) : setPreview(item))}
                        >
                          <DocumentIcon kind={typeLabel(item)} />
                          <span className="docs-filename">{item.name}</span>
                        </button>
                        {search && (
                          <button
                            className="text-button docs-path"
                            onClick={() => openFolder(item.parentId)}
                          >
                            {pathLabel(folderPath(folders, item.parentId))}
                          </button>
                        )}
                      </div>
                      {view.visible.length > 1 && (
                        <div className="docs-meta">
                          {!hidden.includes('creator') && (
                            <div className="docs-creator">
                              <span className="docs-creator-label">
                                {item.createdBy ? 'Created by ' : 'Creator · '}
                              </span>
                              <bdi>{item.createdBy ?? 'Not recorded'}</bdi>
                            </div>
                          )}
                          {!hidden.includes('date') && (
                            <time dateTime={item.createdAt} title={formatDateTime(item.createdAt)}>
                              {formatIndiaDay(item.createdAt)}
                            </time>
                          )}
                          {!hidden.includes('type') && (
                            <span className="docs-type">{typeLabel(item)}</span>
                          )}
                          {!hidden.includes('size') && (
                            <span className={folder ? 'docs-size docs-folder-size' : 'docs-size'}>
                              {folder ? '—' : sizeLabel(item.size)}
                            </span>
                          )}
                        </div>
                      )}
                      <EntryActions item={item} disabled={loading} edit={setAction} />
                    </li>
                  );
                })}
              </ul>
              {items.length > visible && (
                <button
                  className="button secondary docs-more"
                  onClick={() => setVisible(visible + 60)}
                >
                  Show more
                </button>
              )}
            </div>
          ) : (
            <div className="empty-state">
              {search ? (
                <>
                  <Icon name="search" />
                  <h3>No matching files or folders</h3>
                  <button className="text-button" onClick={() => setQuery('')}>
                    Clear search
                  </button>
                </>
              ) : (
                <>
                  <DocumentIcon kind="Folder" />
                  <h3>{folderId ? 'This folder is empty' : 'No documents yet'}</h3>
                  <p>
                    Drop files here or choose <strong>Upload files</strong>. Everyone in this
                    workspace can view and download them.
                  </p>
                </>
              )}
            </div>
          )}
        </div>
      )}
      {action && library && (!viewer || action.type === 'create') && (
        <DocumentActionDialog
          action={action}
          entries={library.entries}
          folders={folders}
          onClose={(reload) => {
            setAction(undefined);
            if (reload) {
              if (action.type === 'create') openFolder(folderId);
              void refresh();
            }
          }}
        />
      )}
      {progress && <UploadDialog progress={progress} />}
      {preview && <DocumentPreview file={preview} onClose={() => setPreview(undefined)} />}
    </section>
  );
}
