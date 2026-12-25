// Office files are ZIP packages. Read only the requested XML parts in memory,
// never expanding embedded images, following links or writing archive paths.
const xmlLimit = 4 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

function check(valid: boolean) {
  if (!valid) throw new Error('Cannot preview this Office document.');
}

async function inflate(bytes: Uint8Array<ArrayBuffer>, size: number, signal: AbortSignal) {
  // Feed small pieces so the decoder cannot inflate an entire malicious ZIP
  // entry before the consumer gets a chance to check its advertised size.
  let next = 0;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      signal.throwIfAborted();
      if (next >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(next, next + 4096));
      next += 4096;
    },
  }).pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const output = new Uint8Array(size);
  let used = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      // Enforce the actual output limit even if the directory understates the size.
      check(used + part.value.byteLength <= size);
      output.set(part.value, used);
      used += part.value.byteLength;
    }
    check(used === size);
    return output;
  } finally {
    await reader.cancel();
  }
}

export async function officeArchive(file: Blob) {
  const data = new DataView(await file.arrayBuffer());
  const short = (offset: number) => data.getUint16(offset, true);
  const int = (offset: number) => data.getUint32(offset, true);
  // End of central directory, possibly followed by a ZIP comment.
  let end = data.byteLength - 22;
  const lowerBound = Math.max(0, end - 65535);
  while (end >= lowerBound && int(end) !== 0x06054b50) end--;
  check(end >= lowerBound && int(end + 4) === 0 && end + 22 + short(end + 20) === data.byteLength);
  const count = short(end + 10);
  let cursor = int(end + 16);
  check(count <= 4096 && cursor + int(end + 12) === end);
  const parts = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    check(int(cursor) === 0x02014b50);
    const length = short(cursor + 28);
    check(length <= 1024);
    const name = decoder.decode(new Uint8Array(data.buffer, cursor + 46, length));
    check(!parts.has(name));
    parts.set(name, cursor);
    cursor += 46 + length + short(cursor + 30) + short(cursor + 32);
  }
  check(cursor === end);

  async function xml(name: string, root: string, signal: AbortSignal): Promise<Element> {
    signal.throwIfAborted();
    const entry = parts.get(name);
    if (entry === undefined) throw new Error('Missing Office document part.');
    const method = short(entry + 10);
    const compressed = int(entry + 20);
    const size = int(entry + 24);
    const local = int(entry + 42);
    check((short(entry + 8) & 1) === 0 && (method === 0 || method === 8));
    check(size <= xmlLimit && compressed <= xmlLimit && int(local) === 0x04034b50);
    const start = local + 30 + short(local + 26) + short(local + 28);
    check(start + compressed <= int(end + 16));
    const bytes = new Uint8Array(data.buffer, start, compressed);
    check(method === 8 || compressed === size);
    const text = decoder.decode(method === 8 ? await inflate(bytes, size, signal) : bytes);
    signal.throwIfAborted();
    // Only parse plain Office XML. Bound DOM size as well as inflated bytes.
    check(!/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(text));
    let tags = 0;
    for (const char of text) if (char === '<') check(++tags <= 100_000);
    const doc = new window.DOMParser().parseFromString(text, 'application/xml');
    check(doc.documentElement.localName === root && !doc.querySelector('parsererror'));
    return doc.documentElement;
  }
  return { xml, has: (name: string) => parts.has(name) };
}
