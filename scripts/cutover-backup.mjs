import process from 'node:process';
import { log } from 'node:console';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { acquireWorkspaceOwnership } from '../dist/src/server/runtime.js';
import { backupDatabase, writeBackupManifest } from '../dist/src/server/storage/backup.js';
import { schemaVersion } from '../dist/src/server/storage/schema.js';
import { inspectPilotBackup } from '../dist/src/server/restore.js';
const [, , directory, target] = process.argv;
if (
  !directory ||
  !target ||
  !isAbsolute(directory) ||
  !isAbsolute(target) ||
  !target.endsWith('.sqlite') ||
  existsSync(target) ||
  existsSync(target + '.json')
)
  throw new Error(
    'Provide the existing absolute live workspace folder and a new absolute .sqlite backup filename.',
  );
const owner = await acquireWorkspaceOwnership(directory, 'live');
try {
  const db = new DatabaseSync(join(owner.dataDirectory, 'live.sqlite'), { readOnly: true });
  try {
    backupDatabase(db, target);
    writeBackupManifest(target, schemaVersion(db), 'live', new Date().toISOString());
  } finally {
    db.close();
  }
  log(inspectPilotBackup(resolve(target), 'live').sha256);
} finally {
  await owner.release();
}
