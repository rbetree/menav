const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..');

const COPY_SKIP = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-node',
  'dev',
  'docs-myself',
  'poster-out',
  '.astro',
  'public',
  'docs',
  'test',
  'workers',
  'admin',
  '.playwright-mcp',
  '.claude',
]);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyRepo(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  fs.readdirSync(repoRoot, { withFileTypes: true }).forEach((entry) => {
    if (COPY_SKIP.has(entry.name)) return;
    fs.cpSync(path.join(repoRoot, entry.name), path.join(targetDir, entry.name), {
      recursive: true,
    });
  });
}

function linkNodeModules(targetDir) {
  const source = path.join(repoRoot, 'node_modules');
  const dest = path.join(targetDir, 'node_modules');
  if (process.platform === 'win32') fs.symlinkSync(source, dest, 'junction');
  else fs.symlinkSync(source, dest, 'dir');
}

function snapshotTree(dir) {
  const entries = [];
  const walk = (current) => {
    const children = fs
      .readdirSync(current, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    children.forEach((entry) => {
      const fullPath = path.join(current, entry.name);
      const relative = path.relative(dir, fullPath).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries.push(`d:${relative}`);
        walk(fullPath);
      } else if (entry.isFile()) {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
        entries.push(`f:${relative}:${digest}`);
      } else {
        entries.push(`o:${relative}`);
      }
    });
  };
  walk(dir);
  return entries;
}

function createCapture() {
  const chunks = [];
  return {
    stream: {
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    },
    text() {
      return chunks.join('');
    },
  };
}

function runSetupCli(cwd, args, options = {}) {
  return spawnSync(process.execPath, [path.join(cwd, 'scripts', 'setup.cjs'), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: options.timeoutMs || 180000,
    env: { ...process.env, NO_COLOR: '1', ...(options.env || {}) },
  });
}

function startSetupProcess(cwd, args, options = {}) {
  const child = spawn(process.execPath, [path.join(cwd, 'scripts', 'setup.cjs'), ...args], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1', ...(options.env || {}) },
  });
  const state = { child, stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    state.stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    state.stderr += chunk;
  });
  return state;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function waitFor(predicate, timeoutMs, intervalMs = 100) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`waitFor 超时（${timeoutMs}ms）`));
      }
    }, intervalMs);
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error(`等待进程退出超时（${timeoutMs}ms）`));
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

module.exports = {
  repoRoot,
  makeTempDir,
  copyRepo,
  linkNodeModules,
  snapshotTree,
  createCapture,
  runSetupCli,
  startSetupProcess,
  getFreePort,
  waitFor,
  waitForExit,
  removeDir,
};
