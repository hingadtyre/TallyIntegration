import process from 'node:process';
import { mkdirSync } from 'node:fs';
import { openAccess, provision } from '../dist/src/hosted/access.js';
import { randomBytes } from 'node:crypto';
const directory = process.env.STOCKBRIDGE_DATA_DIR;
const username = process.argv[2];
if (!directory || !username) throw new Error('Provide a username and STOCKBRIDGE_DATA_DIR.');
if (!process.stdout.isTTY)
  throw new Error('Use a private interactive terminal for the generated password.');
const password = randomBytes(18).toString('base64url');
mkdirSync(directory, { recursive: true });
const db = openAccess(directory);
try {
  provision(db, username, password);
  process.stdout.write('Workspace password: ' + password + '\n');
} finally {
  db.close();
}
