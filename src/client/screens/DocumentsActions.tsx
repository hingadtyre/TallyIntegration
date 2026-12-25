import { useEffect, useState } from 'react';
import type { DocumentEntry } from '../../shared/documents.js';
import { errorMessage } from '../api.js';
import { Icon, Modal } from '../components.js';
import { createFolder, deleteEntry, moveEntry, renameEntry } from './document-api.js';

export type DocumentAction =
  | { type: 'create'; parentId: string | null }
  | { type: 'rename' | 'move' | 'delete'; entry: DocumentEntry };

export function folderPath(folders: Map<string, DocumentEntry>, id: string | null) {
  const parts: DocumentEntry[] = [];
  while (id) {
    const folder = folders.get(id);
    if (!folder) break;
    parts.push(folder);
    id = folder.parentId;
  }
  return parts.reverse();
}

export function pathLabel(parts: DocumentEntry[]) {
  return ['All documents', ...parts.map((part) => part.name)].join(' / ');
}

function destinations(folders: Map<string, DocumentEntry>, entry: DocumentEntry) {
  return [
    { id: '', label: 'All documents' },
    ...Array.from(folders.values())
      .map(({ id }) => ({ id, parts: folderPath(folders, id) }))
      .filter(({ parts }) => !parts.some((part) => part.id === entry.id))
      .map(({ id, parts }) => ({ id, label: pathLabel(parts) }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

export function DocumentActionDialog({
  action,
  folders,
  entries,
  onClose,
}: {
  action: DocumentAction;
  folders: Map<string, DocumentEntry>;
  entries: DocumentEntry[];
  onClose: (reload: boolean) => void;
}) {
  const entry = action.type === 'create' ? undefined : action.entry;
  const parentId = action.type === 'create' ? action.parentId : action.entry.parentId;
  const nonEmpty =
    action.type === 'delete' &&
    action.entry.kind === 'folder' &&
    entries.some((item) => item.parentId === action.entry.id);
  const extension = entry?.kind === 'file' ? entry.name.slice(entry.name.lastIndexOf('.')) : '';
  const [name, setName] = useState(
    entry ? entry.name.slice(0, entry.name.length - extension.length) : '',
  );
  const [destination, setDestination] = useState(parentId ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const title = {
    create: 'New folder',
    rename: 'Rename',
    move: 'Move',
    delete: 'Delete ' + entry?.kind + '?',
  }[action.type];
  const submit = {
    create: 'Create folder',
    rename: 'Rename',
    move: 'Move here',
    delete: 'Delete permanently',
  }[action.type];
  const editingName = action.type === 'create' || action.type === 'rename';
  const unchanged = editingName
    ? !name.trim() || name.trim() + extension === entry?.name
    : action.type === 'move' && (destination || null) === action.entry.parentId;

  function close() {
    if (!saving) onClose(!!error);
  }

  async function save() {
    if (saving || unchanged || nonEmpty) return;
    setSaving(true);
    setError('');
    try {
      switch (action.type) {
        case 'create':
          await createFolder(action.parentId, name.trim());
          break;
        case 'rename':
          await renameEntry(action.entry, name.trim() + extension);
          break;
        case 'move':
          await moveEntry(action.entry, destination || null);
          break;
        case 'delete':
          await deleteEntry(action.entry);
          break;
      }
      onClose(true);
    } catch (err) {
      setSaving(false);
      setError(errorMessage(err));
    }
  }

  return (
    <Modal title={title} onClose={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <p className="modal-intro">
          {entry && (
            <>
              <strong>{entry.name}</strong>
              <br />
            </>
          )}
          {pathLabel(folderPath(folders, parentId))}
        </p>
        {error && (
          <div className="message error" role="alert">
            {error}
          </div>
        )}
        {editingName && (
          <label className="field">
            <span>{entry?.kind === 'file' ? 'File name' : 'Folder name'}</span>
            <div className="docs-name-field">
              <input
                required
                autoFocus
                value={name}
                disabled={saving}
                onChange={(event) => setName(event.target.value)}
              />
              {extension && <span aria-hidden="true">{extension}</span>}
            </div>
          </label>
        )}
        {action.type === 'move' && (
          <label className="field">
            <span>Destination folder</span>
            <select
              value={destination}
              disabled={saving}
              onChange={(event) => setDestination(event.target.value)}
            >
              {destinations(folders, action.entry).map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        {nonEmpty && <p>Only empty folders can be deleted. Move or delete the contents first.</p>}
        {action.type === 'delete' && !nonEmpty && (
          <p>
            This permanently removes the {action.entry.kind} for everyone in this workspace. You
            cannot undo this.
          </p>
        )}
        <div className="modal-actions">
          <button className="button secondary" type="button" disabled={saving} onClick={close}>
            Cancel
          </button>
          {!nonEmpty && (
            <button
              type="submit"
              className={'button ' + (action.type === 'delete' ? 'danger' : 'primary')}
              disabled={saving || unchanged}
            >
              {submit}
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}

export interface UploadProgress {
  controller: AbortController;
  name: string;
  index: number;
  count: number;
  sent: number;
  size: number;
}

export function UploadDialog({ progress }: { progress: UploadProgress }) {
  const { controller, index, count, name, sent, size } = progress;
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, []);
  function cancel() {
    controller.abort();
    setStopping(true);
  }
  return (
    <Modal title={'Uploading ' + index + ' of ' + count} onClose={cancel}>
      <p>{name}</p>
      <progress aria-label="File upload" value={sent} max={size || 1} />
      <div className="modal-actions">
        <button className="button secondary" onClick={cancel} disabled={stopping}>
          {stopping ? 'Cancelling…' : count === 1 ? 'Cancel upload' : 'Cancel remaining uploads'}
        </button>
      </div>
    </Modal>
  );
}

export interface UploadResult {
  name: string;
  savedAs?: string;
  error?: string;
}

export function UploadReceipt({ results, close }: { results: UploadResult[]; close: () => void }) {
  const saved = results.filter((item) => item.savedAs).length;
  const failed = results.length - saved;
  return (
    <div className={'message ' + (failed ? 'error' : 'success')} role={failed ? 'alert' : 'status'}>
      <Icon name={failed ? 'warning' : 'check'} />
      <div className="docs-receipt">
        <strong>
          {saved} of {results.length} uploaded
        </strong>
        <ul>
          {results.map(({ name, savedAs, error }, i) => (
            <li key={i}>
              {name}
              {error ? ' — ' + error : savedAs !== name ? ' saved as ' + savedAs : ''}
            </li>
          ))}
        </ul>
      </div>
      <button className="icon-button" aria-label="Dismiss upload results" onClick={close}>
        <Icon name="close" />
      </button>
    </div>
  );
}
