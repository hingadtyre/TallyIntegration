import { execFileSync } from 'node:child_process';
import { log } from 'node:console';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

process.chdir(resolve(import.meta.dirname, '..'));
const args = process.argv.slice(2);
const reuseRuntime = args.length === 2 && args[0] === '--reuse-runtime';
if (args.length && !reuseRuntime && !(args.length === 1 && args[0] === '--print-name')) {
  throw new Error(
    'Usage: npm run package:hosted [-- --print-name | --reuse-runtime previous.oci.tar]',
  );
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
}

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const revision = git('rev-parse', 'HEAD');
const source = revision.slice(0, 7) + (git('status', '--porcelain') ? '-dirty' : '');
const created = new Date().toISOString();
const timestamp = created.replace(/[:.]/g, '-');
const imageTag = `${timestamp}-${version}-${source}`;
const name = `Stockbridge-Hosted-${imageTag}-linux-amd64.oci.tar`;
if (args[0] === '--print-name') {
  log(name);
} else {
  mkdirSync('releases', { recursive: true });
  const staging = mkdtempSync('releases/.hosted-export-');
  const archive = join(staging, 'image.oci.tar');
  const tag = `stockbridge:${imageTag}`;
  try {
    const run = { stdio: 'inherit', windowsHide: true };
    if (reuseRuntime) {
      if (process.platform !== 'win32' || !process.env.npm_execpath) {
        throw new Error(
          'Run the cached Windows build with npm run package:hosted -- --reuse-runtime previous.oci.tar',
        );
      }
      execFileSync(
        'python',
        [
          'scripts/reuse-hosted-runtime.py',
          args[1],
          archive,
          JSON.stringify({ created, revision, version, tag }),
          process.execPath,
          process.env.npm_execpath,
        ],
        run,
      );
    } else {
      execFileSync(
        'docker',
        [
          'buildx',
          'build',
          '--file',
          'deployment/hosted/Dockerfile',
          '--platform',
          'linux/amd64',
          '--provenance=false',
          '--tag',
          tag,
          '--label',
          `org.opencontainers.image.created=${created}`,
          '--label',
          `org.opencontainers.image.revision=${revision}`,
          '--label',
          `org.opencontainers.image.version=${version}`,
          '--output',
          `type=oci,dest=${archive}`,
          '.',
        ],
        run,
      );
    }
    const output = resolve('releases', name);
    // Publish only a complete archive, without replacing a concurrent export.
    linkSync(archive, output);
    log(`${tag}\n${output}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
