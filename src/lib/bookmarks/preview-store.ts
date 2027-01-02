// 本地可视化导入的文件系统边界：读取当前配置、备份、应用导出 YAML 与撤销，只由本地 CLI 进程调用。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';

import { loadConfig, loadModularConfig } from '../config/index.ts';
import { getConfigValidationErrors } from '../config/validator.ts';
import { ConfigError } from '../errors.ts';
import { buildSearchIndex } from '../search-index/index.ts';
import { buildSiteModel } from '../site-model/index.ts';
import { buildPreviewResult } from './import-plan.ts';
import type { PreviewDiagnostic, PreviewResult } from './import-plan.ts';
import { upsertBookmarksNavText } from './nav.ts';

type ConfigDirRel = 'config/user' | 'config/_default';

type PreviewBackupFile = {
  rel: string;
  existed: boolean;
  sha256: string | null;
};

type PreviewBackup = {
  id: string;
  createdAt: string;
  label: string;
  configDirBefore: ConfigDirRel;
  configUserCreated: boolean;
  files: PreviewBackupFile[];
  changedFiles: string[];
  appliedAt: string | null;
  restoredAt: string | null;
};

type PreviewState = {
  configDirRel: ConfigDirRel | null;
  bookmarksYmlRel: string | null;
  bookmarksYml: string | null;
  bookmarksSha256: string | null;
  siteYmlRel: string | null;
  siteYml: string | null;
  siteHasBookmarksNav: boolean;
  configUserExists: boolean;
  backups: PreviewBackup[];
};

type PreviewIssue = { path: string; message: string };

type ApplyMeta = {
  input?: { file: string; sha256: string; bytes: number };
  counts?: { valid: number; skipped: number; truncated?: number };
  diagnostics?: PreviewDiagnostic[];
};

type ApplyResult =
  | {
      ok: true;
      changedFiles: string[];
      configInitialized: boolean;
      backupId: string | null;
      backup: PreviewBackup | null;
      result: PreviewResult;
    }
  | { ok: false; issues: PreviewIssue[] };

type UndoResult =
  | {
      ok: true;
      backupId: string;
      restoredFiles: string[];
      removedConfigUser: boolean;
      state: PreviewState;
    }
  | { ok: false; message: string };

const BACKUP_DIR = path.join('dev', 'bookmark-import-backups');
const PREVIOUS_DIR = 'previous';
const MANIFEST_FILE = 'manifest.json';
const RESULT_FILE = 'result.json';
const CONFIG_REL_FILES = ['pages/bookmarks.yml', 'site.yml'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function sha256Buffer(buffer: Buffer | string): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isDirectory(targetPath: string): boolean {
  try {
    const stat = fs.lstatSync(targetPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isRegularFile(targetPath: string): boolean {
  try {
    const stat = fs.lstatSync(targetPath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function readTextIfRegularFile(targetPath: string): string | null {
  return isRegularFile(targetPath) ? fs.readFileSync(targetPath, 'utf8') : null;
}

function toPosix(relPath: string): string {
  return relPath.split(path.sep).join('/');
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function atomicWriteText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 临时文件清理失败不覆盖原始错误。
    }
    throw error;
  }
}

function listFilesRecursive(dirPath: string, prefix = ''): string[] {
  const files: string[] = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(absPath, rel));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
}

function getBackupRoot(rootDir: string): string {
  return path.join(rootDir, BACKUP_DIR);
}

function readBackupManifest(backupDir: string): PreviewBackup | null {
  const manifestPath = path.join(backupDir, MANIFEST_FILE);
  if (!isRegularFile(manifestPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
    if (!isRecord(parsed)) return null;
    if (typeof parsed.id !== 'string' || typeof parsed.createdAt !== 'string') return null;
    if (parsed.configDirBefore !== 'config/user' && parsed.configDirBefore !== 'config/_default') {
      return null;
    }
    return parsed as unknown as PreviewBackup;
  } catch {
    return null;
  }
}

function sortBackups(backups: PreviewBackup[]): PreviewBackup[] {
  return backups.sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
  );
}

function listPreviewBackups(rootDir: string): PreviewBackup[] {
  const backupRoot = getBackupRoot(rootDir);
  if (!isDirectory(backupRoot)) return [];
  const backups: PreviewBackup[] = [];
  for (const entry of fs.readdirSync(backupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = readBackupManifest(path.join(backupRoot, entry.name));
    if (manifest) backups.push(manifest);
  }
  return sortBackups(backups);
}

function resolveActiveConfigDir(rootDir: string): {
  configDirRel: ConfigDirRel | null;
  configUserExists: boolean;
} {
  const configUserExists = isDirectory(path.join(rootDir, 'config', 'user'));
  if (configUserExists) return { configDirRel: 'config/user', configUserExists };
  if (isDirectory(path.join(rootDir, 'config', '_default'))) {
    return { configDirRel: 'config/_default', configUserExists };
  }
  return { configDirRel: null, configUserExists };
}

function hasBookmarksNav(siteYml: string | null): boolean {
  if (!siteYml) return false;
  try {
    const docs = yaml.loadAll(siteYml);
    const loaded = docs.length > 0 ? docs[0] : undefined;
    if (!isRecord(loaded) || !Array.isArray(loaded.navigation)) return false;
    return loaded.navigation.some((item) => isRecord(item) && item.id === 'bookmarks');
  } catch {
    return false;
  }
}

function getPreviewState(rootDir: string): PreviewState {
  const resolvedRoot = path.resolve(rootDir);
  const { configDirRel, configUserExists } = resolveActiveConfigDir(resolvedRoot);
  if (!configDirRel) {
    return {
      configDirRel: null,
      bookmarksYmlRel: null,
      bookmarksYml: null,
      bookmarksSha256: null,
      siteYmlRel: null,
      siteYml: null,
      siteHasBookmarksNav: false,
      configUserExists,
      backups: listPreviewBackups(resolvedRoot),
    };
  }
  const bookmarksYmlRel = `${configDirRel}/pages/bookmarks.yml`;
  const siteYmlRel = `${configDirRel}/site.yml`;
  const bookmarksYml = readTextIfRegularFile(
    path.join(resolvedRoot, configDirRel, 'pages', 'bookmarks.yml')
  );
  const siteYml = readTextIfRegularFile(path.join(resolvedRoot, configDirRel, 'site.yml'));
  return {
    configDirRel,
    bookmarksYmlRel,
    bookmarksYml,
    bookmarksSha256: bookmarksYml === null ? null : sha256Buffer(bookmarksYml),
    siteYmlRel,
    siteYml,
    siteHasBookmarksNav: hasBookmarksNav(siteYml),
    configUserExists,
    backups: listPreviewBackups(resolvedRoot),
  };
}

function createBackupManifest(
  rootDir: string,
  options: { label: string; configUserCreated: boolean }
): PreviewBackup {
  const resolvedRoot = path.resolve(rootDir);
  const { configDirRel } = resolveActiveConfigDir(resolvedRoot);
  if (!configDirRel) {
    throw new Error('未找到 config/user 或 config/_default，无法备份当前配置');
  }

  const now = new Date();
  const id = `${now.toISOString().replace(/[-:.]/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
  const backupDir = path.join(getBackupRoot(resolvedRoot), id);
  const previousDir = path.join(backupDir, PREVIOUS_DIR);
  fs.mkdirSync(previousDir, { recursive: true });

  const files: PreviewBackupFile[] = [];
  for (const rel of CONFIG_REL_FILES) {
    const sourcePath = path.join(resolvedRoot, configDirRel, ...rel.split('/'));
    if (!isRegularFile(sourcePath)) {
      files.push({ rel, existed: false, sha256: null });
      continue;
    }
    const content = fs.readFileSync(sourcePath);
    const targetPath = path.join(previousDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
    files.push({ rel, existed: true, sha256: sha256Buffer(content) });
  }

  const manifest: PreviewBackup = {
    id,
    createdAt: now.toISOString(),
    label: options.label,
    configDirBefore: configDirRel,
    configUserCreated: options.configUserCreated,
    files,
    changedFiles: [],
    appliedAt: null,
    restoredAt: null,
  };
  writeJsonAtomic(path.join(backupDir, MANIFEST_FILE), manifest);
  return manifest;
}

function createPreviewBackup(rootDir: string, label = 'manual'): PreviewBackup {
  return createBackupManifest(rootDir, { label, configUserCreated: false });
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loadStagedConfig(stagingConfigDir: string): ReturnType<typeof loadConfig> {
  const previousConfigDir = process.env.MENAV_CONFIG_DIR;
  const previousSnapshot = process.env.MENAV_SNAPSHOT_FILE;
  const previousDiagnostics = process.env.MENAV_CONFIG_DIAGNOSTICS;
  process.env.MENAV_CONFIG_DIR = stagingConfigDir;
  delete process.env.MENAV_SNAPSHOT_FILE;
  process.env.MENAV_CONFIG_DIAGNOSTICS = 'silent';
  try {
    return loadConfig();
  } finally {
    if (previousConfigDir === undefined) delete process.env.MENAV_CONFIG_DIR;
    else process.env.MENAV_CONFIG_DIR = previousConfigDir;
    if (previousSnapshot === undefined) delete process.env.MENAV_SNAPSHOT_FILE;
    else process.env.MENAV_SNAPSHOT_FILE = previousSnapshot;
    if (previousDiagnostics === undefined) delete process.env.MENAV_CONFIG_DIAGNOSTICS;
    else process.env.MENAV_CONFIG_DIAGNOSTICS = previousDiagnostics;
  }
}

function navFailureIssue(reason: string): PreviewIssue {
  if (reason === 'flow_navigation_not_supported') {
    return {
      path: 'config/user/site.yml',
      message:
        'site.yml 的 navigation 使用内联（flow）写法，无法自动插入书签入口；请改为块序列写法并添加 id: bookmarks',
    };
  }
  if (reason === 'navigation_not_array') {
    return {
      path: 'config/user/site.yml',
      message: 'site.yml 的 navigation 不是数组，无法自动插入书签入口',
    };
  }
  if (reason === 'site_yml_not_object') {
    return { path: 'config/user/site.yml', message: 'site.yml 顶层不是对象，无法自动插入书签入口' };
  }
  return { path: 'config/user/site.yml', message: '更新书签导航失败' };
}

function validateStagedConfig(stagingConfigDir: string): PreviewIssue[] {
  let modular: Record<string, unknown> | null = null;
  try {
    modular = loadModularConfig(stagingConfigDir);
  } catch (error) {
    if (error instanceof ConfigError) {
      return [
        { path: '$', message: error.message },
        ...(error.suggestions || []).map((message) => ({ path: '$', message })),
      ];
    }
    return [{ path: '$', message: getErrorMessage(error) }];
  }
  if (!modular) return [{ path: '$', message: '配置目录无法加载' }];

  const issues = getConfigValidationErrors(modular);
  if (issues.length > 0) {
    return issues.slice(0, 20).map((issue) => ({ path: issue.path, message: issue.message }));
  }

  try {
    const config = loadStagedConfig(stagingConfigDir);
    const model = buildSiteModel({ config, externalData: {} });
    const index = buildSearchIndex(model);
    if (!Array.isArray(index.items)) {
      return [{ path: '$', message: '生成的配置无法建立搜索索引' }];
    }
  } catch (error) {
    return [
      {
        path: '$',
        message: `生成的配置无法通过配置加载、站点模型或搜索索引检查：${getErrorMessage(error)}`,
      },
    ];
  }
  return [];
}

function parsePreviewYaml(
  yamlText: string
): { page: Record<string, unknown> } | { issue: PreviewIssue } {
  if (typeof yamlText !== 'string' || yamlText.trim() === '') {
    return { issue: { path: '$', message: 'YAML 内容为空' } };
  }
  let loaded: unknown;
  try {
    const docs = yaml.loadAll(yamlText);
    loaded = docs.length > 0 ? docs[0] : undefined;
  } catch (error) {
    return { issue: { path: '$', message: `YAML 无法解析：${getErrorMessage(error)}` } };
  }
  if (!isRecord(loaded)) {
    return { issue: { path: '$', message: 'YAML 顶层必须是对象' } };
  }
  if (loaded.template !== 'bookmarks') {
    return { issue: { path: 'template', message: 'template 必须为 bookmarks' } };
  }
  if (!Array.isArray(loaded.categories)) {
    return { issue: { path: 'categories', message: 'categories 必须是数组' } };
  }
  return { page: loaded };
}

function restoreFilesFromBackup(rootDir: string, backup: PreviewBackup): string[] {
  const restored: string[] = [];
  if (backup.configDirBefore !== 'config/user') return restored;
  const backupDir = path.join(getBackupRoot(rootDir), backup.id);
  for (const file of backup.files) {
    const targetPath = path.join(rootDir, backup.configDirBefore, ...file.rel.split('/'));
    if (file.existed) {
      const sourcePath = path.join(backupDir, PREVIOUS_DIR, ...file.rel.split('/'));
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, fs.readFileSync(sourcePath));
    } else {
      fs.rmSync(targetPath, { force: true });
    }
    restored.push(`${backup.configDirBefore}/${file.rel}`);
  }
  return restored;
}

function applyPreviewYaml(rootDir: string, yamlText: string, meta: ApplyMeta = {}): ApplyResult {
  const resolvedRoot = path.resolve(rootDir);
  const parsedYaml = parsePreviewYaml(yamlText);
  if ('issue' in parsedYaml) return { ok: false, issues: [parsedYaml.issue] };

  const { configDirRel, configUserExists } = resolveActiveConfigDir(resolvedRoot);
  if (!configDirRel) {
    return {
      ok: false,
      issues: [{ path: '$', message: '未找到 config/user 或 config/_default，无法应用配置' }],
    };
  }
  const configInitializing = configDirRel === 'config/_default' && !configUserExists;
  const baseConfigDir = path.join(resolvedRoot, configDirRel);

  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-import-preview-'));
  const stagingConfigDir = path.join(stagingRoot, 'config');
  try {
    fs.cpSync(baseConfigDir, stagingConfigDir, { recursive: true });
    const stagedPagesDir = path.join(stagingConfigDir, 'pages');
    fs.mkdirSync(stagedPagesDir, { recursive: true });
    fs.writeFileSync(path.join(stagedPagesDir, 'bookmarks.yml'), yamlText, 'utf8');

    const stagedSiteYmlPath = path.join(stagingConfigDir, 'site.yml');
    const stagedSiteRaw = readTextIfRegularFile(stagedSiteYmlPath);
    if (stagedSiteRaw === null) {
      return {
        ok: false,
        issues: [
          { path: `${configDirRel}/site.yml`, message: '配置目录缺少 site.yml，无法更新书签导航' },
        ],
      };
    }
    const nav = upsertBookmarksNavText(stagedSiteRaw);
    if (nav.result.updated) {
      fs.writeFileSync(stagedSiteYmlPath, nav.content, 'utf8');
    } else if (nav.result.reason !== 'already_present') {
      return { ok: false, issues: [navFailureIssue(nav.result.reason)] };
    }

    const validationIssues = validateStagedConfig(stagingConfigDir);
    if (validationIssues.length > 0) return { ok: false, issues: validationIssues };

    let changedFiles: string[];
    if (configInitializing) {
      if (isDirectory(path.join(resolvedRoot, 'config', 'user'))) {
        return {
          ok: false,
          issues: [
            { path: 'config/user', message: 'config/user 已存在，请重新读取当前配置后再应用' },
          ],
        };
      }
      changedFiles = listFilesRecursive(stagingConfigDir).map((rel) => `config/user/${rel}`);
    } else {
      changedFiles = [];
      const currentBookmarks = readTextIfRegularFile(
        path.join(resolvedRoot, 'config', 'user', 'pages', 'bookmarks.yml')
      );
      if (currentBookmarks !== yamlText) changedFiles.push('config/user/pages/bookmarks.yml');
      const currentSite = readTextIfRegularFile(
        path.join(resolvedRoot, 'config', 'user', 'site.yml')
      );
      if (currentSite !== fs.readFileSync(stagedSiteYmlPath, 'utf8')) {
        changedFiles.push('config/user/site.yml');
      }
    }

    const resultBase = {
      file: meta.input?.file ?? 'preview/import.html',
      sha256: meta.input?.sha256 ?? sha256Buffer(yamlText),
      bytes: meta.input?.bytes ?? Buffer.byteLength(yamlText, 'utf8'),
      normalized: {
        valid: meta.counts?.valid ?? 0,
        skipped: meta.counts?.skipped ?? 0,
      },
      truncated: meta.counts?.truncated ?? 0,
      diagnostics: meta.diagnostics ?? [],
    };

    if (changedFiles.length === 0) {
      const result = buildPreviewResult({
        ...resultBase,
        changedFiles: [],
        configInitialized: false,
      });
      return {
        ok: true,
        changedFiles: [],
        configInitialized: false,
        backupId: null,
        backup: null,
        result,
      };
    }

    const backup = createBackupManifest(resolvedRoot, {
      label: 'apply',
      configUserCreated: configInitializing,
    });
    const backupDir = path.join(getBackupRoot(resolvedRoot), backup.id);

    try {
      if (configInitializing) {
        fs.cpSync(stagingConfigDir, path.join(resolvedRoot, 'config', 'user'), { recursive: true });
      } else {
        atomicWriteText(
          path.join(resolvedRoot, 'config', 'user', 'pages', 'bookmarks.yml'),
          yamlText
        );
        if (changedFiles.includes('config/user/site.yml')) {
          atomicWriteText(
            path.join(resolvedRoot, 'config', 'user', 'site.yml'),
            fs.readFileSync(stagedSiteYmlPath, 'utf8')
          );
        }
      }
    } catch (error) {
      try {
        if (configInitializing) {
          fs.rmSync(path.join(resolvedRoot, 'config', 'user'), { recursive: true, force: true });
        } else {
          restoreFilesFromBackup(resolvedRoot, backup);
        }
      } catch {
        // 回滚失败时仍返回原始写入错误，备份目录保留供人工恢复。
      }
      return {
        ok: false,
        issues: [
          { path: '$', message: `写入配置失败，已尝试恢复原配置：${getErrorMessage(error)}` },
        ],
      };
    }

    const appliedAt = new Date().toISOString();
    backup.appliedAt = appliedAt;
    backup.changedFiles = changedFiles;
    writeJsonAtomic(path.join(backupDir, MANIFEST_FILE), backup);

    const result = buildPreviewResult({
      ...resultBase,
      changedFiles,
      configInitialized: configInitializing,
    });
    writeJsonAtomic(path.join(backupDir, RESULT_FILE), result);

    return {
      ok: true,
      changedFiles,
      configInitialized: configInitializing,
      backupId: backup.id,
      backup,
      result,
    };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

function undoPreviewBackup(rootDir: string, backupId?: string): UndoResult {
  const resolvedRoot = path.resolve(rootDir);
  const pending = listPreviewBackups(resolvedRoot).filter((backup) => !backup.restoredAt);
  if (pending.length === 0) {
    return { ok: false, message: '没有可撤销的备份' };
  }
  const appliedPending = pending.filter((backup) => backup.appliedAt !== null);
  const target = backupId ? pending.find((backup) => backup.id === backupId) : appliedPending[0];
  if (!target) {
    return {
      ok: false,
      message: backupId ? '未找到对应的备份' : '没有可撤销的应用记录',
    };
  }
  if (backupId && pending[0].id !== backupId) {
    return { ok: false, message: '请按顺序撤销最近的备份' };
  }

  let removedConfigUser = false;
  let restoredFiles: string[] = [];
  if (target.configUserCreated) {
    const userDir = path.join(resolvedRoot, 'config', 'user');
    if (isDirectory(userDir)) {
      fs.rmSync(userDir, { recursive: true, force: true });
      removedConfigUser = true;
    }
  } else {
    restoredFiles = restoreFilesFromBackup(resolvedRoot, target);
  }

  const manifestPath = path.join(getBackupRoot(resolvedRoot), target.id, MANIFEST_FILE);
  target.restoredAt = new Date().toISOString();
  writeJsonAtomic(manifestPath, target);

  return {
    ok: true,
    backupId: target.id,
    restoredFiles,
    removedConfigUser,
    state: getPreviewState(resolvedRoot),
  };
}

function getConfigFiles(rootDir: string): {
  source: ConfigDirRel | null;
  files: Array<{ rel: string; content: string }>;
} {
  const resolvedRoot = path.resolve(rootDir);
  const { configDirRel } = resolveActiveConfigDir(resolvedRoot);
  if (!configDirRel) return { source: null, files: [] };
  const baseDir = path.join(resolvedRoot, configDirRel);
  const files: Array<{ rel: string; content: string }> = [];
  for (const rel of listFilesRecursive(baseDir)) {
    if (!/\.(ya?ml)$/i.test(rel)) continue;
    const absPath = path.join(baseDir, ...rel.split('/'));
    if (!isRegularFile(absPath)) continue;
    files.push({ rel: toPosix(rel), content: fs.readFileSync(absPath, 'utf8') });
  }
  return { source: configDirRel, files };
}

export {
  BACKUP_DIR,
  applyPreviewYaml,
  createPreviewBackup,
  getConfigFiles,
  getPreviewState,
  listPreviewBackups,
  undoPreviewBackup,
};
export type {
  ApplyMeta,
  ApplyResult,
  ConfigDirRel,
  PreviewBackup,
  PreviewBackupFile,
  PreviewIssue,
  PreviewState,
  UndoResult,
};
