import { build } from 'vite';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
mkdirSync('.cache', { recursive: true });
mkdirSync('releases', { recursive: true });
const folder = mkdtempSync(resolve('.cache/connector-'));
await build({
  configFile: false,
  publicDir: false,
  build: {
    target: 'node24',
    outDir: folder,
    emptyOutDir: false,
    minify: false,
    lib: { entry: 'src/connector/main.ts', formats: ['es'], fileName: () => 'connector.mjs' },
    rolldownOptions: { platform: 'node', external: /^node:/ },
  },
});
for (const file of ['node.exe', 'LICENSE']) copyFileSync(join(runtime, file), join(folder, file));
for (const file of ['Install.ps1', 'Install.cmd'])
  copyFileSync(join('deployment/connector', file), join(folder, file));
const target = resolve('releases/Stockbridge-Connector.zip');
const tmp = folder + '.zip';
execFileSync('tar.exe', ['-a', '-cf', tmp, '-C', folder, '.']);
renameSync(tmp, target);
log(target);
