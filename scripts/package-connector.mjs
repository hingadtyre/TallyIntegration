import { build } from 'vite';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { log } from 'node:console';
if (process.platform !== 'win32' || process.arch !== 'x64' || !process.version.startsWith('v24.'))
  throw new Error('Build the Windows x64 connector with Node 24.');
const runtime = resolve(
  process.env.STOCKBRIDGE_NODE_DIR || '.tools/node-' + process.version + '-win-x64',
);
if (
  execFileSync(join(runtime, 'node.exe'), ['--version'], { encoding: 'utf8' }).trim() !==
  process.version
)
  throw new Error('The Windows runtime version must match the build.');
const cache = resolve('.cache');
mkdirSync(cache, { recursive: true });
mkdirSync('releases', { recursive: true });
const staging = mkdtempSync(join(cache, 'connector-'));
if (dirname(staging) !== cache) throw new Error('Unexpected connector staging directory.');
const payload = join(staging, 'payload');
const archive = join(staging, 'connector.zip');
const target = resolve('releases/Stockbridge-Connector.zip');
try {
  await build({
    configFile: false,
    publicDir: false,
    build: {
      target: 'node24',
      outDir: payload,
      emptyOutDir: false,
      minify: false,
      lib: { entry: 'src/connector/main.ts', formats: ['es'], fileName: () => 'connector.mjs' },
      rolldownOptions: { platform: 'node', external: /^node:/ },
    },
  });
  const compiler = join(
    process.env.SystemRoot,
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  execFileSync(
    compiler,
    [
      '/nologo',
      '/target:winexe',
      '/platform:x64',
      '/optimize+',
      '/warnaserror+',
      '/out:' + join(payload, 'Stockbridge.Connector.exe'),
      resolve('deployment/connector/Launcher.cs'),
    ],
    { windowsHide: true, stdio: 'inherit' },
  );
  for (const file of ['node.exe', 'LICENSE'])
    copyFileSync(join(runtime, file), join(payload, file));
  for (const file of [
    'Install.ps1',
    'Control.ps1',
    'Install.cmd',
    'Restart.cmd',
    'Status.cmd',
    'Logs.cmd',
    'Stop.cmd',
    'Uninstall.cmd',
  ])
    copyFileSync(join('deployment/connector', file), join(payload, file));
  // Explorer's compressed-folder view hides entries nested under a literal "./".
  execFileSync('tar.exe', ['-a', '-cf', archive, '-C', payload, ...readdirSync(payload)]);
  renameSync(archive, target);
} finally {
  rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
}
log(target);
