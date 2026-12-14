import process from 'node:process';
import { mkdirSync } from 'node:fs';
import { openAccess, provision } from '../dist/src/hosted/access.js';
import { randomBytes } from 'node:crypto';
const directory = process.env.STOCKBRIDGE_DATA_DIR;
const username = process.argv[2];
const onlyIfMissing = process.argv[3] === '--if-missing';
if (!directory || !username) throw new Error('Provide a username and STOCKBRIDGE_DATA_DIR.');
if (process.argv.length > (onlyIfMissing ? 4 : 3))
  throw new Error('Use hosted-user.mjs USERNAME [--if-missing].');
mkdirSync(directory, { recursive: true });
const db = openAccess(directory);
try {
  const existing = onlyIfMissing && db.prepare('SELECT username FROM owner WHERE id=1').get();
  if (existing) {
    process.stdout.write('Using existing workspace login: ' + existing.username + '\n');
  } else {
    if (!process.stdout.isTTY)
      throw new Error('Use a private interactive terminal for the generated password.');
    const password = randomBytes(18).toString('base64url');
    if (provision(db, username, password, { onlyIfMissing }) !== false)
      process.stdout.write(
        'Workspace username: ' + username + '\nWorkspace password: ' + password + '\n',
      );
  }
} finally {
  db.close();
}
