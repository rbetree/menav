'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { runProcessSync } = require('./process.cjs');

// 构建与运行入口实际依赖的包；缺任意一个都说明 node_modules 不可直接使用
const KEY_PACKAGES = ['esbuild', 'astro', 'typescript', 'js-yaml', 'zod'];
const GIT_TIMEOUT_MS = 5000;

function parseVersion(value) {
  const match = String(value || '')
    .trim()
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function compareVersions(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

function readPackageJson(repoRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

function checkNode(repoRoot, currentVersion = process.versions.node) {
  const packageJson = readPackageJson(repoRoot);
  if (!packageJson) {
    return { status: 'failed', detail: '缺少或无法解析 package.json', required: null };
  }
  const enginesNode = packageJson.engines && packageJson.engines.node;
  const match = String(enginesNode || '').match(/>=\s*(\d+(?:\.\d+){0,2})/);
  if (!match) {
    return { status: 'failed', detail: 'package.json 缺少 engines.node 版本要求', required: null };
  }
  const normalized = match[1].split('.');
  while (normalized.length < 3) normalized.push('0');
  const required = parseVersion(normalized.join('.'));
  const current = parseVersion(currentVersion);
  if (!current || !required) {
    return {
      status: 'failed',
      detail: `无法解析 Node.js 版本（当前 ${currentVersion}）`,
      required: String(enginesNode),
    };
  }
  if (compareVersions(current, required) < 0) {
    return {
      status: 'failed',
      detail: `Node.js 版本过低：当前 ${currentVersion}，要求 ${enginesNode}`,
      required: String(enginesNode),
    };
  }
  return {
    status: 'ok',
    detail: `Node.js ${currentVersion}，要求 ${enginesNode}`,
    required: String(enginesNode),
  };
}

function checkLockfile(repoRoot) {
  const lockPath = path.join(repoRoot, 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    return { status: 'missing', detail: '缺少 package-lock.json' };
  }
  return { status: 'ok', detail: 'package-lock.json 存在' };
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function checkDependencies(repoRoot) {
  const nodeModules = path.join(repoRoot, 'node_modules');
  if (!fs.existsSync(nodeModules)) {
    return { status: 'missing', detail: 'node_modules 不存在，需要运行 npm ci' };
  }
  if (!fs.existsSync(path.join(nodeModules, '.package-lock.json'))) {
    return {
      status: 'incomplete',
      detail: 'node_modules 缺少 .package-lock.json，无法确认安装完整',
    };
  }

  const missing = KEY_PACKAGES.filter(
    (name) => !fs.existsSync(path.join(nodeModules, name, 'package.json'))
  );
  if (missing.length > 0) {
    return { status: 'incomplete', detail: `node_modules 缺少依赖：${missing.join(', ')}` };
  }

  const lock = readJsonFile(path.join(repoRoot, 'package-lock.json'));
  if (lock && lock.packages && typeof lock.packages === 'object') {
    for (const name of KEY_PACKAGES) {
      const lockEntry = lock.packages[`node_modules/${name}`];
      const installed = readJsonFile(path.join(nodeModules, name, 'package.json'));
      if (
        lockEntry &&
        lockEntry.version &&
        installed &&
        installed.version &&
        lockEntry.version !== installed.version
      ) {
        return {
          status: 'incomplete',
          detail: `${name} 版本与 lockfile 不一致（已安装 ${installed.version}，lockfile ${lockEntry.version}）`,
        };
      }
    }
  }

  return { status: 'ok', detail: 'node_modules 依赖完整且与 lockfile 一致' };
}

function runGit(repoRoot, args) {
  return runProcessSync('git', args, { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
}

function readGitInfo(repoRoot) {
  const inside = runGit(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    return { available: false, branch: null, commit: null, dirty: null, remoteUrl: null };
  }
  const branchResult = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const commitResult = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const statusResult = runGit(repoRoot, ['status', '--porcelain']);
  const remoteResult = runGit(repoRoot, ['remote', 'get-url', 'origin']);

  const branchRaw = branchResult.status === 0 ? branchResult.stdout.trim() : '';
  return {
    available: true,
    branch: branchRaw && branchRaw !== 'HEAD' ? branchRaw : null,
    commit: commitResult.status === 0 ? commitResult.stdout.trim() || null : null,
    dirty: statusResult.status === 0 ? statusResult.stdout.trim().length > 0 : null,
    remoteUrl: remoteResult.status === 0 ? remoteResult.stdout.trim() || null : null,
  };
}

function inspectConfigSource(repoRoot) {
  const userDir = path.join(repoRoot, 'config', 'user');
  const defaultDir = path.join(repoRoot, 'config', '_default');

  if (fs.existsSync(userDir)) {
    if (!fs.existsSync(path.join(userDir, 'site.yml'))) {
      return {
        status: 'failed',
        source: 'config/user',
        detail: '检测到 config/user 但缺少 site.yml；运行 npm run config:doctor 诊断',
      };
    }
    return {
      status: 'ok',
      source: 'config/user',
      detail: '使用 config/user（完全替换 config/_default）',
    };
  }
  if (fs.existsSync(defaultDir)) {
    return {
      status: 'ok',
      source: 'config/_default',
      detail: '未发现 config/user，使用 config/_default',
    };
  }
  return { status: 'failed', source: null, detail: '缺少 config/user 与 config/_default' };
}

function sanitizeRemoteUrl(remoteUrl) {
  if (!remoteUrl) return null;
  // 远端地址里可能带凭据，状态文件与输出都不保留
  return String(remoteUrl).replace(/(https?:\/\/)[^/\s@]+@/i, '$1');
}

function discoverCommon(repoRoot, env) {
  const node = checkNode(repoRoot, process.versions.node);
  const lockfile = checkLockfile(repoRoot);
  const dependencies = checkDependencies(repoRoot);
  const git = readGitInfo(repoRoot);
  const configSource = inspectConfigSource(repoRoot);

  const gitDetail = git.available
    ? `分支 ${git.branch || 'detached'}，提交 ${git.commit ? git.commit.slice(0, 7) : '未知'}，工作树${git.dirty ? '有未提交改动' : '干净'}`
    : '未检测到 git 仓库';

  const steps = [
    { name: 'inspect_node', status: node.status, detail: node.detail },
    { name: 'inspect_lockfile', status: lockfile.status, detail: lockfile.detail },
    { name: 'inspect_dependencies', status: dependencies.status, detail: dependencies.detail },
    { name: 'inspect_git', status: git.available ? 'ok' : 'skipped', detail: gitDetail },
    { name: 'inspect_config_source', status: configSource.status, detail: configSource.detail },
  ];

  const repository =
    sanitizeRemoteUrl(git.remoteUrl) || `local:${path.basename(path.resolve(repoRoot))}`;
  const branch = git.branch || 'main';

  return {
    node,
    lockfile,
    dependencies,
    git,
    configSource,
    steps,
    identity: { repository, branch, account: null, projectId: null },
  };
}

module.exports = {
  KEY_PACKAGES,
  parseVersion,
  compareVersions,
  readPackageJson,
  checkNode,
  checkLockfile,
  checkDependencies,
  readGitInfo,
  inspectConfigSource,
  sanitizeRemoteUrl,
  discoverCommon,
};
