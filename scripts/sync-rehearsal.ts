import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import yaml from 'js-yaml';

import { createLogger, isVerbose, startTimer } from '../src/lib/logging/logger.ts';

const log = createLogger('sync:rehearsal');

const DEFAULT_PROTECTION_PATH = path.join(
  __dirname,
  'templates',
  'personal-sync',
  'protection.json'
);

const EXIT_CODES: Record<SyncRehearsalStatus, number> = {
  verified: 0,
  conflict: 2,
  'protected-violation': 2,
  'verification-failed': 3,
  'publish-failed': 4,
  'merge-failed': 1,
};

export type SyncRehearsalStatus =
  | 'verified'
  | 'conflict'
  | 'protected-violation'
  | 'verification-failed'
  | 'publish-failed'
  | 'merge-failed';

export type VerificationManifest = {
  config?: { globs?: string[] };
  build?: { command?: string };
  bookmarks?: { html?: string; pageId?: string };
  search?: { index?: string; pageId?: string };
};

export type ProtectionManifest = {
  protected: string[];
  generated: string[];
  verification?: VerificationManifest;
};

export type ProtectedFileEntry = {
  path: string;
  sha256: string;
  bytes: number;
};

export type ProtectedDigest = {
  digest: string;
  files: ProtectedFileEntry[];
};

export type PreUpgradeRecord = {
  commit: string;
  branch: string;
  upstreamCommit: string;
  protectedDigest: string;
  files: ProtectedFileEntry[];
};

export type VerificationStep = {
  name: string;
  ok: boolean;
  skipped?: boolean;
  exitCode?: number;
  durationMs?: number;
  detail: string;
  outputTail?: string;
};

export type RollbackRecord = {
  performed: boolean;
  available: boolean;
  toCommit: string;
  backupDir: string;
  command: string;
  digestAfter?: string;
  digestMatchesPreUpgrade?: boolean;
};

export type SyncRehearsalReport = {
  status: SyncRehearsalStatus;
  repo: string;
  originalBranch: string;
  tempBranch: string | null;
  preUpgrade: PreUpgradeRecord | null;
  backup: { dir: string; outsideRepo: boolean; fileCount: number } | null;
  merge: {
    merged: boolean;
    mergeInProgress: boolean;
    conflicts: string[];
    protectedConflicts: string[];
    unprotectedConflicts: string[];
    protectedPreserved: boolean;
    updatedByUpstream: string[];
    violations: string[];
  };
  diff: {
    stat: string;
    files: string[];
    upstreamPreview: { stat: string; files: string[] };
  };
  verification: { ok: boolean; steps: VerificationStep[] };
  publish: {
    requested: boolean;
    published: boolean;
    remote: string | null;
    branch: string;
    commit: string | null;
    reason?: string;
  };
  rollback: RollbackRecord | null;
  verifiedCommit: string | null;
  error?: string;
};

export type RehearseSyncOptions = {
  repoDir: string;
  upstream: string;
  upstreamBranch?: string;
  branch?: string;
  backupDir?: string;
  reportPath?: string;
  protection?: ProtectionManifest | string;
  publish?: string | false;
  env?: Record<string, string>;
};

type GitResult = { status: number; stdout: string; stderr: string };

type BackupManifest = {
  createdAt: string;
  repo: string;
  preUpgrade: PreUpgradeRecord;
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function createTimestamp(): string {
  return new Date().toISOString().replace(/[-:.]/g, '').replace('T', '-').slice(0, 15);
}

function tailLines(text: string, maxLines: number): string {
  const lines = text.split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
}

function hashBuffer(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function hashFile(filePath: string): string {
  return hashBuffer(fs.readFileSync(filePath));
}

function runGit(args: string[], cwd: string, env?: Record<string, string>): GitResult {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });
  return {
    status: typeof result.status === 'number' ? result.status : 1,
    stdout: String(result.stdout || '').trim(),
    stderr: String(result.stderr || '').trim(),
  };
}

function gitBlob(repoDir: string, ref: string, relativePath: string): Buffer | null {
  const result = spawnSync('git', ['show', `${ref}:${relativePath}`], {
    cwd: repoDir,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) return null;
  if (Buffer.isBuffer(result.stdout)) return result.stdout;
  return Buffer.from(String(result.stdout || ''), 'utf8');
}

function segmentToRegExp(segment: string): RegExp {
  const escaped = segment
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

export function matchGlob(pattern: string, relativePath: string): boolean {
  const patternParts = normalizePath(pattern).split('/').filter(Boolean);
  const pathParts = normalizePath(relativePath).split('/').filter(Boolean);
  const memo = new Map<string, boolean>();

  const walk = (patternIndex: number, pathIndex: number): boolean => {
    const key = `${patternIndex}:${pathIndex}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result: boolean;
    if (patternIndex === patternParts.length) {
      result = pathIndex === pathParts.length;
    } else if (patternParts[patternIndex] === '**') {
      result =
        walk(patternIndex + 1, pathIndex) ||
        (pathIndex < pathParts.length && walk(patternIndex, pathIndex + 1));
    } else if (
      pathIndex < pathParts.length &&
      segmentToRegExp(patternParts[patternIndex]).test(pathParts[pathIndex])
    ) {
      result = walk(patternIndex + 1, pathIndex + 1);
    } else {
      result = false;
    }

    memo.set(key, result);
    return result;
  };

  return walk(0, 0);
}

export function loadProtectionManifest(source?: ProtectionManifest | string): ProtectionManifest {
  if (source && typeof source === 'object') return source;

  const manifestPath = source ? path.resolve(source) : DEFAULT_PROTECTION_PATH;
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ProtectionManifest;
  if (!parsed || !Array.isArray(parsed.protected) || !Array.isArray(parsed.generated)) {
    throw new Error(`保护范围模板缺少 protected/generated：${manifestPath}`);
  }
  return parsed;
}

export function isGeneratedPath(manifest: ProtectionManifest, relativePath: string): boolean {
  const normalized = normalizePath(relativePath);
  return manifest.generated.some((pattern) => matchGlob(pattern, normalized));
}

export function isProtectedPath(manifest: ProtectionManifest, relativePath: string): boolean {
  const normalized = normalizePath(relativePath);
  if (isGeneratedPath(manifest, normalized)) return false;
  return manifest.protected.some((pattern) => matchGlob(pattern, normalized));
}

function walkRepoFiles(repoDir: string): string[] {
  const files: string[] = [];
  const skipDirs = new Set(['.git', 'node_modules']);

  const walk = (currentDir: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.forEach((entry) => {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) return;
        walk(fullPath);
        return;
      }
      if (!entry.isFile()) return;
      files.push(normalizePath(path.relative(repoDir, fullPath)));
    });
  };

  walk(repoDir);
  return files.sort();
}

export function collectProtectedFiles(repoDir: string, manifest: ProtectionManifest): string[] {
  return walkRepoFiles(repoDir).filter((relativePath) => isProtectedPath(manifest, relativePath));
}

export function computeProtectedDigest(
  repoDir: string,
  manifest: ProtectionManifest
): ProtectedDigest {
  const files = collectProtectedFiles(repoDir, manifest).map((relativePath) => {
    const absolutePath = path.join(repoDir, ...relativePath.split('/'));
    const content = fs.readFileSync(absolutePath);
    return {
      path: relativePath,
      sha256: hashBuffer(content),
      bytes: content.length,
    };
  });

  const digest = `sha256:${crypto
    .createHash('sha256')
    .update(files.map((file) => `${file.path}\0${file.sha256}\n`).join(''))
    .digest('hex')}`;

  return { digest, files };
}

export function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function assertOutsideRepo(repoDir: string, targetPath: string, label: string): void {
  if (isPathInside(repoDir, targetPath)) {
    throw new Error(`${label}必须位于仓库之外：${targetPath}`);
  }
}

export function createBackup(params: {
  repoDir: string;
  manifest: ProtectionManifest;
  backupDir: string;
  preUpgrade: PreUpgradeRecord;
}): { dir: string; manifestPath: string; fileCount: number } {
  const { repoDir, manifest, backupDir, preUpgrade } = params;
  assertOutsideRepo(repoDir, backupDir, '备份目录');

  const filesDir = path.join(backupDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });

  const files = collectProtectedFiles(repoDir, manifest);
  files.forEach((relativePath) => {
    const source = path.join(repoDir, ...relativePath.split('/'));
    const destination = path.join(filesDir, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  });

  const manifestPath = path.join(backupDir, 'manifest.json');
  const backupManifest: BackupManifest = {
    createdAt: new Date().toISOString(),
    repo: path.resolve(repoDir),
    preUpgrade,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(backupManifest, null, 2) + '\n', 'utf8');

  return { dir: backupDir, manifestPath, fileCount: files.length };
}

export function restoreProtectedFromBackup(params: {
  repoDir: string;
  backupDir: string;
  manifest: ProtectionManifest;
}): { digest: string; matches: boolean; fileCount: number } {
  const { repoDir, backupDir, manifest } = params;
  const backupManifest = JSON.parse(
    fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8')
  ) as BackupManifest;

  collectProtectedFiles(repoDir, manifest).forEach((relativePath) => {
    fs.rmSync(path.join(repoDir, ...relativePath.split('/')), { force: true });
  });

  const filesDir = path.join(backupDir, 'files');
  backupManifest.preUpgrade.files.forEach((file) => {
    const source = path.join(filesDir, ...file.path.split('/'));
    const destination = path.join(repoDir, ...file.path.split('/'));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  });

  const restored = computeProtectedDigest(repoDir, manifest);
  return {
    digest: restored.digest,
    matches: restored.digest === backupManifest.preUpgrade.protectedDigest,
    fileCount: restored.files.length,
  };
}

export function restoreLastGood(params: {
  repoDir: string;
  backupDir: string;
  manifest?: ProtectionManifest | string;
}): { restoredTo: string; digest: string; matches: boolean; fileCount: number } {
  const { repoDir, backupDir } = params;
  const manifest = loadProtectionManifest(params.manifest);
  const backupManifest = JSON.parse(
    fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8')
  ) as BackupManifest;
  const targetCommit = backupManifest.preUpgrade.commit;

  const reset = runGit(['reset', '--hard', targetCommit], repoDir);
  if (reset.status !== 0) {
    throw new Error(`回退到 ${targetCommit} 失败：${reset.stderr || reset.stdout}`);
  }

  const restored = restoreProtectedFromBackup({ repoDir, backupDir, manifest });
  return {
    restoredTo: targetCommit,
    digest: restored.digest,
    matches: restored.matches,
    fileCount: restored.fileCount,
  };
}

function runConfigValidation(repoDir: string, manifest: ProtectionManifest): VerificationStep {
  const globs = manifest.verification?.config?.globs ?? [
    'config/user/**/*.yml',
    'config/user/**/*.yaml',
  ];
  const files = walkRepoFiles(repoDir).filter((relativePath) =>
    globs.some((pattern) => matchGlob(pattern, relativePath))
  );

  if (files.length === 0) {
    return { name: 'config', ok: false, detail: `未找到配置文件：${globs.join(', ')}` };
  }

  const errors: string[] = [];
  files.forEach((relativePath) => {
    try {
      const docs = yaml.loadAll(
        fs.readFileSync(path.join(repoDir, ...relativePath.split('/')), 'utf8')
      );
      const hasObject = docs.some(
        (doc) => Boolean(doc) && typeof doc === 'object' && !Array.isArray(doc)
      );
      if (!hasObject) errors.push(`${relativePath} 为空或不是对象`);
    } catch (error) {
      errors.push(`${relativePath} 解析失败：${getErrorMessage(error)}`);
    }
  });

  if (errors.length > 0) {
    return { name: 'config', ok: false, detail: errors.join('; ') };
  }
  return { name: 'config', ok: true, detail: `解析 ${files.length} 个配置文件` };
}

function runCommandStep(
  name: string,
  command: string,
  cwd: string,
  env?: Record<string, string>
): VerificationStep {
  const startedAt = Date.now();
  const result = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });
  const exitCode = typeof result.status === 'number' ? result.status : 1;
  const output = [result.stdout, result.stderr]
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .join('\n')
    .trim();

  return {
    name,
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - startedAt,
    detail: exitCode === 0 ? `命令成功：${command}` : `命令失败（exit=${exitCode}）：${command}`,
    outputTail: tailLines(output, 20),
  };
}

function runBookmarksCheck(repoDir: string, manifest: ProtectionManifest): VerificationStep {
  const htmlRelative = manifest.verification?.bookmarks?.html ?? 'dist/index.html';
  const pageId = manifest.verification?.bookmarks?.pageId ?? 'bookmarks';
  const htmlPath = path.join(repoDir, ...htmlRelative.split('/'));
  if (!fs.existsSync(htmlPath)) {
    return { name: 'bookmarks', ok: false, detail: `缺少构建产物：${htmlRelative}` };
  }

  const html = fs.readFileSync(htmlPath, 'utf8');
  const markers = [`data-page-template="${pageId}"`, `id="${pageId}"`, `page-template-${pageId}`];
  const matched = markers.find((marker) => html.includes(marker));
  return matched
    ? { name: 'bookmarks', ok: true, detail: `书签页标记存在（${matched}）` }
    : {
        name: 'bookmarks',
        ok: false,
        detail: `${htmlRelative} 缺少书签页标记：${markers.join(' / ')}`,
      };
}

function runSearchCheck(repoDir: string, manifest: ProtectionManifest): VerificationStep {
  const indexRelative = manifest.verification?.search?.index ?? 'dist/search-index.json';
  const pageId = manifest.verification?.search?.pageId ?? 'bookmarks';
  const indexPath = path.join(repoDir, ...indexRelative.split('/'));
  if (!fs.existsSync(indexPath)) {
    return { name: 'search', ok: false, detail: `缺少搜索索引：${indexRelative}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch (error) {
    return {
      name: 'search',
      ok: false,
      detail: `搜索索引不是有效 JSON：${getErrorMessage(error)}`,
    };
  }

  const record = parsed as { schemaVersion?: unknown; items?: unknown } | null;
  if (!record || typeof record !== 'object' || record.schemaVersion !== 1) {
    return { name: 'search', ok: false, detail: '搜索索引 schemaVersion 异常' };
  }
  if (!Array.isArray(record.items) || record.items.length === 0) {
    return { name: 'search', ok: false, detail: '搜索索引 items 为空' };
  }

  const items = record.items as Array<Record<string, unknown> | null>;
  const invalid = items.find(
    (item) => !item || typeof item !== 'object' || !item.pageId || !item.title || !item.type
  );
  if (invalid) {
    return { name: 'search', ok: false, detail: '搜索索引存在缺失基础字段的条目' };
  }

  const pageItems = items.filter((item) => item && item.pageId === pageId);
  if (pageId && pageItems.length === 0) {
    return { name: 'search', ok: false, detail: `搜索索引缺少 ${pageId} 页条目` };
  }

  return {
    name: 'search',
    ok: true,
    detail: `索引 ${items.length} 条，${pageId} 页 ${pageItems.length} 条`,
  };
}

function verifyProtectedPreservation(params: {
  repoDir: string;
  preUpgrade: ProtectedDigest;
  mergeBase: string;
  upstreamCommit: string;
}): { updatedByUpstream: string[]; violations: string[] } {
  const { repoDir, preUpgrade, mergeBase, upstreamCommit } = params;
  const updatedByUpstream: string[] = [];
  const violations: string[] = [];

  preUpgrade.files.forEach((entry) => {
    const absolutePath = path.join(repoDir, ...entry.path.split('/'));
    const currentExists = fs.existsSync(absolutePath) && fs.statSync(absolutePath).isFile();
    const currentSha = currentExists ? hashFile(absolutePath) : null;
    if (currentExists && currentSha === entry.sha256) return;

    const upstreamBlob = gitBlob(repoDir, upstreamCommit, entry.path);
    const baseBlob = gitBlob(repoDir, mergeBase, entry.path);
    const upstreamSha = upstreamBlob ? hashBuffer(upstreamBlob) : null;
    const baseSha = baseBlob ? hashBuffer(baseBlob) : null;

    if (currentExists) {
      // 只有用户升级前未改动（与共同祖先一致）的文件才允许跟随上游更新
      if (upstreamSha && currentSha === upstreamSha && baseSha && entry.sha256 === baseSha) {
        updatedByUpstream.push(entry.path);
        return;
      }
      violations.push(`受保护文件被改写：${entry.path}`);
      return;
    }

    if (!upstreamBlob && baseSha && entry.sha256 === baseSha) {
      updatedByUpstream.push(entry.path);
      return;
    }
    violations.push(`受保护文件丢失：${entry.path}`);
  });

  return { updatedByUpstream, violations };
}

function rollbackRehearsal(params: {
  repoDir: string;
  originalBranch: string;
  tempBranch: string;
  preCommit: string;
  backupDir: string;
  manifest: ProtectionManifest;
}): RollbackRecord {
  const { repoDir, originalBranch, tempBranch, preCommit, backupDir, manifest } = params;
  runGit(['checkout', originalBranch], repoDir);
  const head = runGit(['rev-parse', 'HEAD'], repoDir).stdout;
  if (head !== preCommit) runGit(['reset', '--hard', preCommit], repoDir);
  runGit(['branch', '-D', tempBranch], repoDir);

  const restored = restoreProtectedFromBackup({ repoDir, backupDir, manifest });
  return {
    performed: true,
    available: true,
    toCommit: preCommit,
    backupDir,
    command: `git reset --hard ${preCommit}`,
    digestAfter: restored.digest,
    digestMatchesPreUpgrade: restored.matches,
  };
}

function writeReport(reportPath: string, report: SyncRehearsalReport): void {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
}

function getIdentityArgs(repoDir: string): string[] {
  const args: string[] = [];
  if (!runGit(['config', 'user.name'], repoDir).stdout) {
    args.push('-c', 'user.name=menav-sync-rehearsal');
  }
  if (!runGit(['config', 'user.email'], repoDir).stdout) {
    args.push('-c', 'user.email=menav-sync-rehearsal@users.noreply.github.com');
  }
  return args;
}

function createTempBranchName(repoDir: string): string {
  const base = `sync-rehearsal/${createTimestamp()}`;
  let candidate = base;
  let suffix = 1;
  while (
    runGit(['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`], repoDir).status === 0
  ) {
    suffix += 1;
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

function emptyReport(
  repoDir: string,
  originalBranch: string,
  publishRemote: string | null,
  branch: string
): SyncRehearsalReport {
  return {
    status: 'merge-failed',
    repo: path.resolve(repoDir),
    originalBranch,
    tempBranch: null,
    preUpgrade: null,
    backup: null,
    merge: {
      merged: false,
      mergeInProgress: false,
      conflicts: [],
      protectedConflicts: [],
      unprotectedConflicts: [],
      protectedPreserved: true,
      updatedByUpstream: [],
      violations: [],
    },
    diff: { stat: '', files: [], upstreamPreview: { stat: '', files: [] } },
    verification: { ok: false, steps: [] },
    publish: {
      requested: Boolean(publishRemote),
      published: false,
      remote: publishRemote,
      branch,
      commit: null,
    },
    rollback: null,
    verifiedCommit: null,
  };
}

export function rehearseSync(options: RehearseSyncOptions): SyncRehearsalReport {
  const repoDir = path.resolve(options.repoDir);
  const manifest = loadProtectionManifest(options.protection);
  const upstreamBranch = options.upstreamBranch || 'main';
  const publishRemote =
    typeof options.publish === 'string' && options.publish ? options.publish : null;
  const env = options.env || {};

  const inside = runGit(['rev-parse', '--is-inside-work-tree'], repoDir);
  if (inside.status !== 0 || inside.stdout !== 'true') {
    throw new Error(`不是 git 工作区：${repoDir}`);
  }

  const status = runGit(['status', '--porcelain'], repoDir);
  if (status.status !== 0) throw new Error(`读取工作区状态失败：${status.stderr}`);
  if (status.stdout !== '') {
    throw new Error('工作区不干净，请先提交或清理后再运行同步演练');
  }

  const branchResult = runGit(['symbolic-ref', '--short', 'HEAD'], repoDir);
  if (branchResult.status !== 0 || !branchResult.stdout) {
    throw new Error('当前处于分离 HEAD，无法确定个人仓库分支');
  }
  const originalBranch = branchResult.stdout;
  const branch = options.branch || originalBranch;

  const timestamp = createTimestamp();
  const backupDir = options.backupDir
    ? path.resolve(options.backupDir)
    : path.join(os.tmpdir(), 'menav-sync-rehearsal', `${path.basename(repoDir)}-${timestamp}`);
  assertOutsideRepo(repoDir, backupDir, '备份目录');

  const reportPath = options.reportPath
    ? path.resolve(options.reportPath)
    : path.join(backupDir, 'report.json');
  assertOutsideRepo(repoDir, reportPath, '报告文件');

  const report = emptyReport(repoDir, originalBranch, publishRemote, branch);

  const fetch = runGit(['fetch', options.upstream, upstreamBranch], repoDir);
  if (fetch.status !== 0) {
    report.status = 'merge-failed';
    report.error = `拉取上游失败：${fetch.stderr || fetch.stdout}`;
    writeReport(reportPath, report);
    return report;
  }
  const upstreamCommit = runGit(['rev-parse', 'FETCH_HEAD'], repoDir).stdout;
  if (!upstreamCommit) {
    report.status = 'merge-failed';
    report.error = '无法解析上游提交';
    writeReport(reportPath, report);
    return report;
  }

  const preCommit = runGit(['rev-parse', 'HEAD'], repoDir).stdout;
  const preDigest = computeProtectedDigest(repoDir, manifest);
  const preUpgrade: PreUpgradeRecord = {
    commit: preCommit,
    branch: originalBranch,
    upstreamCommit,
    protectedDigest: preDigest.digest,
    files: preDigest.files,
  };
  report.preUpgrade = preUpgrade;

  const backup = createBackup({ repoDir, manifest, backupDir, preUpgrade });
  report.backup = {
    dir: backup.dir,
    outsideRepo: !isPathInside(repoDir, backup.dir),
    fileCount: backup.fileCount,
  };

  const mergeBaseResult = runGit(['merge-base', 'HEAD', upstreamCommit], repoDir);
  if (mergeBaseResult.status !== 0 || !mergeBaseResult.stdout) {
    report.status = 'merge-failed';
    report.error = '当前分支与上游没有共同祖先，已停止且未改动任何文件';
    writeReport(reportPath, report);
    return report;
  }
  const mergeBase = mergeBaseResult.stdout;

  // 合并前先记录上游带来的差异，供人工和报告审阅
  const previewNames = runGit(
    ['-c', 'core.quotepath=false', 'diff', '--name-only', `HEAD...${upstreamCommit}`],
    repoDir
  );
  const previewStat = runGit(['diff', '--stat', `HEAD...${upstreamCommit}`], repoDir);
  report.diff.upstreamPreview = {
    stat: previewStat.stdout,
    files: previewNames.stdout.split(/\r?\n/).filter(Boolean),
  };

  const tempBranch = createTempBranchName(repoDir);
  report.tempBranch = tempBranch;
  const checkout = runGit(['checkout', '-b', tempBranch], repoDir);
  if (checkout.status !== 0) {
    report.status = 'merge-failed';
    report.error = `创建临时分支失败：${checkout.stderr || checkout.stdout}`;
    writeReport(reportPath, report);
    return report;
  }

  // 普通合并，不自动偏向任一侧：受保护内容冲突必须停下来由人处理
  const merge = runGit(
    [...getIdentityArgs(repoDir), 'merge', '--no-ff', '--no-edit', upstreamCommit],
    repoDir
  );
  if (merge.status !== 0) {
    const unmerged = runGit(
      ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'],
      repoDir
    )
      .stdout.split(/\r?\n/)
      .filter(Boolean);
    const mergeInProgress =
      runGit(['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'], repoDir).status === 0;

    if (mergeInProgress && unmerged.length > 0) {
      // 保留合并冲突现场：不 abort、不 reset、不推送，原分支保持升级前提交
      report.status = 'conflict';
      report.merge = {
        merged: false,
        mergeInProgress: true,
        conflicts: unmerged,
        protectedConflicts: unmerged.filter((file) => isProtectedPath(manifest, file)),
        unprotectedConflicts: unmerged.filter((file) => !isProtectedPath(manifest, file)),
        protectedPreserved: true,
        updatedByUpstream: [],
        violations: [],
      };
      report.rollback = {
        performed: false,
        available: true,
        toCommit: preCommit,
        backupDir: backup.dir,
        command: `git reset --hard ${preCommit}`,
      };
      writeReport(reportPath, report);
      return report;
    }

    if (mergeInProgress) runGit(['merge', '--abort'], repoDir);
    report.rollback = rollbackRehearsal({
      repoDir,
      originalBranch,
      tempBranch,
      preCommit,
      backupDir: backup.dir,
      manifest,
    });
    report.status = 'merge-failed';
    report.error = `合并失败：${merge.stderr || merge.stdout}`;
    writeReport(reportPath, report);
    return report;
  }

  const postMergeDigest = computeProtectedDigest(repoDir, manifest);
  const preservation = verifyProtectedPreservation({
    repoDir,
    preUpgrade: preDigest,
    mergeBase,
    upstreamCommit,
  });
  report.merge = {
    merged: true,
    mergeInProgress: false,
    conflicts: [],
    protectedConflicts: [],
    unprotectedConflicts: [],
    protectedPreserved: preservation.violations.length === 0,
    updatedByUpstream: preservation.updatedByUpstream,
    violations: preservation.violations,
  };

  if (preservation.violations.length > 0) {
    report.rollback = rollbackRehearsal({
      repoDir,
      originalBranch,
      tempBranch,
      preCommit,
      backupDir: backup.dir,
      manifest,
    });
    report.status = 'protected-violation';
    writeReport(reportPath, report);
    return report;
  }

  const diffNames = runGit(
    ['-c', 'core.quotepath=false', 'diff', '--name-only', `${preCommit}..HEAD`],
    repoDir
  );
  const diffStat = runGit(['diff', '--stat', `${preCommit}..HEAD`], repoDir);
  const changedFiles = diffNames.stdout.split(/\r?\n/).filter(Boolean);
  report.diff = {
    stat: diffStat.stdout,
    files: changedFiles,
    upstreamPreview: report.diff.upstreamPreview,
  };

  const steps: VerificationStep[] = [
    {
      name: 'diff',
      ok: diffNames.status === 0 && diffStat.status === 0,
      detail: `${changedFiles.length} 个文件变更`,
      outputTail: tailLines(diffStat.stdout, 20),
    },
    runConfigValidation(repoDir, manifest),
  ];

  const buildCommand = manifest.verification?.build?.command;
  if (!buildCommand) {
    steps.push({ name: 'build', ok: false, detail: '保护范围模板未配置构建命令' });
  } else {
    steps.push(runCommandStep('build', buildCommand, repoDir, env));
  }

  const buildStep = steps.find((step) => step.name === 'build');
  if (buildStep && buildStep.ok) {
    steps.push(runBookmarksCheck(repoDir, manifest));
    steps.push(runSearchCheck(repoDir, manifest));
  } else {
    steps.push({
      name: 'bookmarks',
      ok: false,
      skipped: true,
      detail: '构建未通过，跳过书签页检查',
    });
    steps.push({
      name: 'search',
      ok: false,
      skipped: true,
      detail: '构建未通过，跳过搜索索引检查',
    });
  }

  const afterBuildDigest = computeProtectedDigest(repoDir, manifest);
  if (afterBuildDigest.digest !== postMergeDigest.digest) {
    steps.push({
      name: 'protected-stability',
      ok: false,
      detail: '验证过程改写了受保护文件',
    });
  }

  const verificationOk = steps.every((step) => step.ok);
  report.verification = { ok: verificationOk, steps };

  if (!verificationOk) {
    report.rollback = rollbackRehearsal({
      repoDir,
      originalBranch,
      tempBranch,
      preCommit,
      backupDir: backup.dir,
      manifest,
    });
    report.status = 'verification-failed';
    report.publish = {
      requested: Boolean(publishRemote),
      published: false,
      remote: publishRemote,
      branch,
      commit: null,
      reason: 'verification-failed',
    };
    writeReport(reportPath, report);
    return report;
  }

  const verifiedCommit = runGit(['rev-parse', 'HEAD'], repoDir).stdout;
  report.verifiedCommit = verifiedCommit;
  report.rollback = {
    performed: false,
    available: true,
    toCommit: preCommit,
    backupDir: backup.dir,
    command: `git reset --hard ${preCommit}`,
  };

  if (!publishRemote) {
    // 未请求发布：保留临时分支供检查，切回原分支不改动原分支
    runGit(['checkout', originalBranch], repoDir);
    report.status = 'verified';
    writeReport(reportPath, report);
    return report;
  }

  const remoteRef = runGit(['ls-remote', publishRemote, `refs/heads/${branch}`], repoDir);
  const remoteSha = remoteRef.stdout.split(/\s+/)[0] || '';
  if (remoteRef.status !== 0 || (remoteSha && remoteSha !== preCommit)) {
    report.rollback = rollbackRehearsal({
      repoDir,
      originalBranch,
      tempBranch,
      preCommit,
      backupDir: backup.dir,
      manifest,
    });
    report.status = 'publish-failed';
    report.publish.reason = '远端分支已变化或无法读取';
    writeReport(reportPath, report);
    return report;
  }

  // 只推送通过验证的确切提交
  const push = runGit(['push', publishRemote, `${verifiedCommit}:refs/heads/${branch}`], repoDir);
  if (push.status !== 0) {
    report.rollback = rollbackRehearsal({
      repoDir,
      originalBranch,
      tempBranch,
      preCommit,
      backupDir: backup.dir,
      manifest,
    });
    report.status = 'publish-failed';
    report.publish.reason = `推送失败：${push.stderr || push.stdout}`;
    writeReport(reportPath, report);
    return report;
  }

  runGit(['checkout', originalBranch], repoDir);
  const fastForward = runGit(['merge', '--ff-only', verifiedCommit], repoDir);
  if (fastForward.status === 0) {
    runGit(['branch', '-d', tempBranch], repoDir);
  }
  report.publish = {
    requested: true,
    published: true,
    remote: publishRemote,
    branch,
    commit: verifiedCommit,
  };
  report.status = 'verified';
  writeReport(reportPath, report);
  return report;
}

function printUsage(): void {
  console.log(
    [
      '用法：npm run sync:rehearsal -- --repo <个人仓库目录> --upstream <上游地址> [选项]',
      '',
      '选项：',
      '  --repo <dir>             个人仓库工作区，默认当前目录',
      '  --upstream <url|remote>  公开仓库地址或 git remote 名',
      '  --upstream-branch <name> 上游分支，默认 main',
      '  --branch <name>          发布目标分支，默认当前分支',
      '  --backup-dir <dir>       仓库外备份目录，默认系统临时目录',
      '  --report <file>          仓库外报告文件，默认备份目录下 report.json',
      '  --protection <file>      保护范围模板，默认 scripts/templates/personal-sync/protection.json',
      '  --publish <remote>       验证通过后把确切提交推送到该 remote',
      '  --json                   输出完整 JSON 报告',
    ].join('\n')
  );
}

type CliOptions = {
  repoDir: string;
  upstream: string;
  upstreamBranch: string;
  branch?: string;
  backupDir?: string;
  reportPath?: string;
  protection?: string;
  publish: string | false;
  json: boolean;
};

function parseCliArgs(argv: string[]): CliOptions | null {
  const options: CliOptions = {
    repoDir: process.cwd(),
    upstream: 'upstream',
    upstreamBranch: 'main',
    publish: false,
    json: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = (): string => {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少参数`);
      index += 1;
      return value;
    };

    if (arg === '--repo') options.repoDir = nextValue();
    else if (arg === '--upstream') options.upstream = nextValue();
    else if (arg === '--upstream-branch') options.upstreamBranch = nextValue();
    else if (arg === '--branch') options.branch = nextValue();
    else if (arg === '--backup-dir') options.backupDir = nextValue();
    else if (arg === '--report') options.reportPath = nextValue();
    else if (arg === '--protection') options.protection = nextValue();
    else if (arg === '--publish') options.publish = nextValue();
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') {
      printUsage();
      return null;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return options;
}

function printSummary(report: SyncRehearsalReport): void {
  const meta = (extra: Record<string, unknown> = {}) => ({
    status: report.status,
    ...extra,
  });

  if (report.status === 'verified') {
    log.ok(
      '同步演练通过',
      meta({ commit: report.verifiedCommit, published: report.publish.published })
    );
  } else if (report.status === 'conflict') {
    log.error(
      '检测到合并冲突，已保留现场并停止',
      meta({ protected: report.merge.protectedConflicts.join(',') })
    );
  } else {
    log.error('同步演练未通过', meta({ reason: report.error || report.publish.reason || '' }));
  }

  if (report.preUpgrade) {
    log.info('升级前基线', {
      commit: report.preUpgrade.commit,
      digest: report.preUpgrade.protectedDigest,
      files: report.preUpgrade.files.length,
    });
  }
  if (report.backup)
    log.info('备份目录', { dir: report.backup.dir, files: report.backup.fileCount });
  report.verification.steps.forEach((step) => {
    if (step.ok) log.info(`验证 ${step.name}`, { detail: step.detail });
    else log.warn(`验证 ${step.name}`, { skipped: step.skipped, detail: step.detail });
  });
  if (report.rollback) {
    log.info('回退记录', {
      performed: report.rollback.performed,
      toCommit: report.rollback.toCommit,
      digestMatches: report.rollback.digestMatchesPreUpgrade,
    });
  }
}

function main(): void {
  const elapsedMs = startTimer();
  let options: CliOptions | null;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    log.error('参数错误', { message: getErrorMessage(error) });
    process.exitCode = 1;
    return;
  }
  if (!options) return;

  try {
    const report = rehearseSync({
      repoDir: options.repoDir,
      upstream: options.upstream,
      upstreamBranch: options.upstreamBranch,
      branch: options.branch,
      backupDir: options.backupDir,
      reportPath: options.reportPath,
      protection: options.protection,
      publish: options.publish,
    });
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printSummary(report);
      log.info('结束', { ms: elapsedMs(), status: report.status });
    }
    process.exitCode = EXIT_CODES[report.status];
  } catch (error) {
    log.error('执行失败', { message: getErrorMessage(error) });
    if (isVerbose() && error instanceof Error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

export { DEFAULT_PROTECTION_PATH, EXIT_CODES };
