import { workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { backupDatabase, writeBackupManifest } from './backup.js';

const { file, path, schemaVersion, mode, createdAt } = workerData;
const source = new DatabaseSync(file, { readOnly: true });
try {
  source.exec('PRAGMA busy_timeout = 5000');
  backupDatabase(source, path);
} finally {
  source.close();
}
writeBackupManifest(path, schemaVersion, mode, createdAt);
