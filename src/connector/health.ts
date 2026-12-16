import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';

function localDay(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
}

export function connectorLog(directory: string) {
  const logs = join(directory, 'logs');
  let day = '';
  function rotate(now: Date) {
    const today = localDay(now);
    if (today === day) return;
    mkdirSync(logs, { recursive: true });
    const start = new Date(now);
    start.setDate(start.getDate() - 6);
    const oldest = localDay(start);
    for (const name of readdirSync(logs)) {
      const date = /^connector-(\d{4}-\d\d-\d\d)\.log$/.exec(name)?.[1];
      if (date && date < oldest) unlinkSync(join(logs, name));
    }
    day = today;
  }
  // Only pass fixed event descriptions, never a request, response or exception.
  return (event?: string, now = new Date()) => {
    try {
      rotate(now);
      if (event) {
        const line = day + ' ' + now.toTimeString().slice(0, 8) + ' ' + event + '\r\n';
        appendFileSync(join(logs, 'connector-' + day + '.log'), line);
      }
    } catch {
      // A locked log or unavailable disk must not interrupt stock reads.
    }
  };
}

// A read-only Windows named pipe, scoped to the installing profile. No timer,
// network listener, Tally request or hosted job is needed to check responsiveness.
function pipeName(directory: string) {
  return (
    '\\\\.\\pipe\\Stockbridge-' + createHash('sha256').update(directory.toLowerCase()).digest('hex')
  );
}

export async function serveHealth(directory: string, status: () => string) {
  const server = createServer((client) => {
    client.on('error', () => client.destroy());
    client.end(status());
  });
  server.listen(pipeName(directory));
  await once(server, 'listening');
  return server;
}

export function probeHealth(directory: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = createConnection(pipeName(directory));
    const finish = (message: string) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(message);
    };
    const timer = setTimeout(() => finish(''), 4000);
    socket.once('error', () => finish(''));
    socket.once('data', (data) => finish(data.toString()));
    socket.once('end', () => finish(''));
  });
}
