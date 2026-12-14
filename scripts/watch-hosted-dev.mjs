import { fork, spawn } from 'node:child_process';
import { error, log } from 'node:console';
import { once } from 'node:events';
import { watch } from 'node:fs';
import { join, sep } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { ensureNativeUser, openBrowser, prepare, startLocalShop } from './hosted-dev-local.mjs';

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Start the hosted development shop with npm run dev:hosted.');

async function npmRun(script) {
  const job = spawn(process.execPath, [npm, 'run', script], {
    stdio: 'inherit',
    windowsHide: true,
  });
  const [code, signal] = await once(job, 'exit');
  if (code !== 0) throw new Error(`npm run ${script} stopped (${signal ?? code}).`);
}

// The child gets a fresh Node module cache for every server restart. The parent
// keeps the HTTPS proxy, browser and simulated Tally running on the same ports.
let backend;
async function startBackend() {
  const child = fork(new URL('./hosted-dev.mjs', import.meta.url), ['backend'], {
    windowsHide: true,
  });
  backend = child;
  const exited = once(child, 'exit').then(([code, signal]) => {
    if (backend === child) {
      backend = undefined;
      error(`Local backend stopped (${signal ?? code}).`);
    }
  });
  await Promise.race([
    once(child, 'message').then(([message]) => {
      if (message?.type !== 'ready') throw new Error('Unexpected local backend startup message.');
    }),
    exited.then(() => {
      throw new Error('Local backend exited before it was ready.');
    }),
  ]);
  return { stop: stopBackend };
}

async function stopBackend() {
  const child = backend;
  backend = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  if (child.connected) child.send({ type: 'stop' }, () => {});
  await exited;
}

const rootInputs = new Set([
  'index.html',
  'vite.config.ts',
  'tsconfig.json',
  'package.json',
  'package-lock.json',
]);
const abort = new globalThis.AbortController();
let closeShop;
let currentBuild;
let timer;
let pending = new Set();
let retry = [];

function connectorOnly(path) {
  return (
    path.startsWith('src/connector/') ||
    path.startsWith('deployment/connector/') ||
    path === 'scripts/package-connector.mjs'
  );
}

function webOnly(path) {
  return (
    path.startsWith('src/client/') ||
    path.startsWith('public/') ||
    path === 'index.html' ||
    path === 'vite.config.ts'
  );
}

async function rebuild(changes) {
  const initial = !closeShop;
  // The TypeScript project checks tests together with the application.
  const paths = changes.filter((path) => path !== 'tests' && !path.startsWith('tests/'));
  // Shared and server modules can also be imported by the connector bundle.
  const buildApp = initial || paths.some((path) => !connectorOnly(path));
  const buildZip = initial || paths.some((path) => !webOnly(path));
  if (buildApp) await npmRun('build');
  else if (
    paths.length !== changes.length ||
    paths.some((path) => path.startsWith('src/connector/'))
  )
    await npmRun('check');
  if (buildZip && !abort.signal.aborted) await npmRun('package:connector');
  if (abort.signal.aborted) return;
  if (!paths.length && !initial) {
    log('Type check passed.');
    return;
  }

  if (initial) {
    prepare();
    await ensureNativeUser();
    closeShop = await startLocalShop(startBackend);
    if (abort.signal.aborted) return;
    try {
      await openBrowser();
    } catch (cause) {
      await closeShop();
      closeShop = undefined;
      throw cause;
    }
  } else {
    // The server-rendered sign-in page shares these two client modules.
    const restart = paths.some(
      (path) =>
        (!webOnly(path) && !connectorOnly(path)) ||
        path === 'src/client/components.tsx' ||
        path === 'src/client/format.ts',
    );
    if (restart || !backend) {
      await stopBackend();
      if (abort.signal.aborted) return;
      await startBackend();
    }
    if (!abort.signal.aborted) log('Changes ready. Refresh the browser (Ctrl+R).');
  }
  if (initial && !abort.signal.aborted)
    log('Hosted preview ready. Watching for edits. Press Ctrl+C to stop.');
}

// Keep failed inputs for the next save. Edits arriving mid-build are queued
// separately, so a fix saved while a failing compiler runs is still processed.
function flush() {
  if (currentBuild || !pending.size || abort.signal.aborted) return;
  const paths = [...new Set([...retry, ...pending])];
  pending = new Set();
  currentBuild = rebuild(paths)
    .then(
      () => {
        retry = [];
      },
      (cause) => {
        retry = paths;
        if (!abort.signal.aborted) error(cause.message, 'Fix the issue and save to retry.');
      },
    )
    .finally(() => {
      currentBuild = undefined;
      if (pending.size && !abort.signal.aborted) schedule();
    });
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(flush, 180);
}

async function close() {
  if (abort.signal.aborted) return;
  abort.abort();
  clearTimeout(timer);
  await currentBuild;
  await closeShop?.();
}

process.once('SIGINT', close);
process.once('SIGTERM', close);

try {
  // Watch parent directories so an editor replacing a file via rename remains visible.
  for (const dir of ['.', 'scripts', 'src', 'tests', 'public', 'deployment/connector']) {
    const recursive = !['.', 'scripts'].includes(dir);
    const observer = watch(dir, { recursive, signal: abort.signal }, (_event, name) => {
      const path = name ? join(dir, name).split(sep).join('/') : dir;
      if (dir === '.' && name && !rootInputs.has(path)) return;
      if (dir === 'scripts' && name && path !== 'scripts/package-connector.mjs') return;
      pending.add(path);
      schedule();
    });
    observer.on('error', (cause) => {
      error('Hosted file watcher stopped:', cause.message);
      process.exitCode = 1;
      void close();
    });
  }
  pending.add('initial');
  flush();
} catch (cause) {
  await close();
  throw cause;
}
