import process from 'node:process';
import {
  ensureNativeUser,
  openBrowser,
  prepare,
  provisionNativeUser,
  startLocalShop,
  startNativeBackend,
} from './hosted-dev-local.mjs';

async function serve(startBackend, launchBrowser = false) {
  const close = await startLocalShop(startBackend);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  if (launchBrowser) {
    try {
      await openBrowser();
    } catch (error) {
      await close();
      throw error;
    }
  }
}

// The preview supervisor keeps HTTPS and the fixture running across backend restarts.
async function serveUntilStopped() {
  if (!process.send) throw new Error('Start this backend through the hosted preview.');
  const shutdown = Promise.withResolvers();
  process.once('disconnect', shutdown.resolve);
  process.once('SIGINT', shutdown.resolve);
  process.once('SIGTERM', shutdown.resolve);
  process.on('message', (message) => {
    if (message?.type === 'stop') shutdown.resolve();
  });
  const runtime = await startNativeBackend();
  try {
    if (process.connected) {
      process.send({ type: 'ready' }, (error) => {
        if (error) shutdown.resolve();
      });
    }
    await shutdown.promise;
  } finally {
    await runtime.stop();
    if (process.connected) process.disconnect();
  }
}

switch (process.argv[2]) {
  case 'prepare':
    prepare();
    break;
  case 'serve':
    await serve();
    break;
  case 'native':
    await serve(startNativeBackend);
    break;
  case 'browser':
    await openBrowser();
    break;
  case 'native-user':
    provisionNativeUser();
    break;
  case 'launch':
    prepare();
    ensureNativeUser();
    await serve(startNativeBackend, true);
    break;
  case 'backend':
    await serveUntilStopped();
    break;
  default:
    throw new Error(
      'Use prepare, serve (Docker backend), native, native-user, browser, or launch.',
    );
}
