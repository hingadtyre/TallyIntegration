import {
  DOCUMENT_CHUNK_SIZE,
  type DocumentEntry,
  type DocumentLibrary,
} from '../../shared/documents.js';
import { readJsonResponse, requestJson } from '../api.js';

export const loadLibrary = () => requestJson<DocumentLibrary>('/documents/library');
export const createFolder = (parentId: string | null, name: string) =>
  requestJson<void>('/documents/folder', { parentId, name });
export const renameEntry = ({ id, version }: DocumentEntry, name: string) =>
  requestJson<void>('/documents/rename', { id, version, name });
export const moveEntry = ({ id, version }: DocumentEntry, parentId: string | null) =>
  requestJson<void>('/documents/move', { id, version, parentId });
export const deleteEntry = ({ id, version }: DocumentEntry) =>
  requestJson<void>('/documents/delete', { id, version });
export const downloadUrl = (file: DocumentEntry) =>
  '/api/documents/download?' + new URLSearchParams({ id: file.id });

export async function readPreview(file: DocumentEntry, maxBytes: number, signal: AbortSignal) {
  const partial = maxBytes < file.size;
  const response = await fetch(downloadUrl(file), {
    signal,
    headers: partial ? { Range: 'bytes=0-' + (maxBytes - 1) } : {},
  });
  if (!response.ok) return readJsonResponse<Blob>(response);
  if (
    (partial && response.status !== 206) ||
    Number(response.headers.get('Content-Length')) > maxBytes
  )
    throw new Error('Download the original to view the entire file.');
  return response.blob();
}

export async function uploadFile(
  parentId: string | null,
  file: File,
  onProgress: (bytesSent: number) => void,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  // Retain the reservation ID even if Cancel is pressed while the server opens the upload.
  const { id } = await requestJson<{ id: string }>('/documents/start', {
    parentId,
    name: file.name,
    size: file.size,
  });
  try {
    for (let offset = 0; offset < file.size; offset += DOCUMENT_CHUNK_SIZE) {
      const end = Math.min(offset + DOCUMENT_CHUNK_SIZE, file.size);
      const params = new URLSearchParams({ id, offset: String(offset) });
      const response = await fetch('/api/documents/chunk?' + params, {
        signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Stockbridge-Request': '1' },
        body: file.slice(offset, end),
      });
      await readJsonResponse(response);
      onProgress(end);
    }
    signal.throwIfAborted();
    return await requestJson<DocumentEntry>('/documents/finish', { id });
  } catch (error) {
    // Expiry and restart also reclaim incomplete transfers if connectivity has been lost.
    await requestJson('/documents/cancel', { id }).catch(() => undefined);
    throw error;
  }
}
