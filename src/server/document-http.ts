import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { DOCUMENT_CHUNK_SIZE } from '../shared/documents.js';
import type { WorkspaceUser } from './workspace-user.js';
import type { Documents } from './documents.js';
import { InputError } from './validation.js';

export function isDocumentChunk(request: IncomingMessage, path: string) {
  return (
    path === '/api/documents/chunk' &&
    request.headers['content-type'] === 'application/octet-stream'
  );
}

function parameters(request: IncomingMessage) {
  return new URL(request.url!, 'http://localhost').searchParams;
}

export async function receiveChunk(
  library: Documents,
  request: IncomingMessage,
  user?: WorkspaceUser,
) {
  const params = parameters(request);
  const offset = params.get('offset');
  if (!offset || !/^\d{1,9}$/.test(offset)) throw new InputError('Invalid file offset.');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > DOCUMENT_CHUNK_SIZE) throw new InputError('File chunk too large.', 413);
    parts.push(part);
  }
  library.append(params.get('id') ?? '', Number(offset), Buffer.concat(parts, size), user);
}

// A preview only needs the first few bytes of some files. Standard single ranges also
// allow a browser to continue an interrupted download without buffering the original.
function requestedBytes(range: string | undefined, size: number) {
  if (!range) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || !(match[1] || match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

export async function documentDownload(
  library: Documents,
  request: IncomingMessage,
  response: ServerResponse,
) {
  const file = library.file(parameters(request).get('id') ?? '');
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Accept-Ranges', 'bytes');
  const range = requestedBytes(request.headers.range, file.size);
  if (!range) {
    response.writeHead(416, { 'Content-Range': 'bytes */' + file.size });
    response.end();
    return;
  }
  const { start, end } = range;
  const name = encodeURIComponent(file.name).replace(
    /['()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16),
  );
  if (request.headers.range)
    response.setHeader('Content-Range', `bytes ${start}-${end}/${file.size}`);
  response.writeHead(request.headers.range ? 206 : 200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': end - start + 1,
    'Content-Disposition': "attachment; filename*=UTF-8''" + name,
  });
  async function* bytes() {
    for (
      let index = Math.floor(start / DOCUMENT_CHUNK_SIZE);
      index * DOCUMENT_CHUNK_SIZE <= end;
      index++
    ) {
      const base = index * DOCUMENT_CHUNK_SIZE;
      const chunk = library.chunk(file.id, index);
      yield chunk.subarray(Math.max(0, start - base), end - base + 1);
    }
  }
  await pipeline(bytes(), response);
}
