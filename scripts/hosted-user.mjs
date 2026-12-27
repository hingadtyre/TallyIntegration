import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { mkdirSync } from 'node:fs';
import { openAccess, provision } from '../dist/src/hosted/access.js';
import { randomBytes } from 'node:crypto';
const directory = process.env.STOCKBRIDGE_DATA_DIR;
const username = process.argv[2];
const options = process.argv.slice(3);
const onlyIfMissing = options.includes('--if-missing');
const choice = options.filter((arg) => arg === '--viewer' || arg === '--owner');
if (
  !directory ||
  !username?.trim() ||
  username.startsWith('--') ||
  choice.length > 1 ||
  options.length !== choice.length + Number(onlyIfMissing)
)
  throw new Error(
    'Use hosted-user.mjs USERNAME [--viewer | --owner] [--if-missing] with STOCKBRIDGE_DATA_DIR set.',
  );
mkdirSync(directory, { recursive: true });
const db = openAccess(directory);
try {
  let role = choice[0]?.slice(2);
  if (!role && onlyIfMissing) role = 'owner'; // Existing unattended first-owner bootstrap.
  if (!role) {
    if (!process.stdin.isTTY || !process.stdout.isTTY)
      throw new Error('Choose the login role in a private interactive terminal.');
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      role = (
        await prompt.question(
          'Login role (viewer = uploads, folders and own quotations, owner = full access and replaces existing owner): ',
        )
      )
        .trim()
        .toLowerCase();
    } finally {
      prompt.close();
    }
  }
  if (role !== 'owner' && role !== 'viewer') throw new Error('Choose viewer or owner.');
  const existing =
    onlyIfMissing &&
    (role === 'owner'
      ? db.prepare('SELECT username FROM owner WHERE id=1').get()
      : db.prepare('SELECT username FROM viewers WHERE username=?').get(username.trim()));
  if (existing) {
    process.stdout.write('Using existing workspace login: ' + existing.username + '\n');
  } else {
    if (!process.stdout.isTTY)
      throw new Error('Use a private interactive terminal for the generated password.');
    const password = randomBytes(18).toString('base64url');
    if (provision(db, username, password, { onlyIfMissing, role }))
      process.stdout.write(
        'Workspace role: ' +
          role +
          '\nWorkspace username: ' +
          username.trim() +
          '\nWorkspace password: ' +
          password +
          '\n',
      );
  }
} finally {
  db.close();
}
