import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { recordActivity } from './activity.js';
import type { Store } from './store.js';
import { isFullyQualifiedPath } from './filesystem-path.js';
import { InputError } from './validation.js';

export async function createBackup(store: Store): Promise<{ path: string; verified: true }> {
  const state = store.read();
  if (!isFullyQualifiedPath(state.settings.backupFolder, true))
    throw new InputError(
      'Choose a fully qualified backup folder in Settings before creating a backup.',
    );
  const createdAt = new Date().toISOString();
  const filename = `stockbridge-${state.mode}-${createdAt.replaceAll(':', '-')}-${randomUUID().slice(0, 8)}.sqlite`;
  const path = join(state.settings.backupFolder, filename);
  // VACUUM, verification and hashing can cover a full shop's worth of documents.
  // A dedicated WAL reader lets the dashboard and stock checks continue.
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL('./storage/backup-worker.js', import.meta.url), {
      workerData: {
        file: store.file,
        path,
        schemaVersion: store.schemaVersion,
        mode: state.mode,
        createdAt,
      },
    });
    worker.once('error', reject);
    worker.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('Backup did not finish.')),
    );
  });
  store.update((current) =>
    recordActivity(current, 'backup', 'A verified local backup was created.'),
  );
  return { path, verified: true };
}
