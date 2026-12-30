import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createLogger } from '../logging/logger.ts';
import { ConfigError } from '../errors.ts';
import type { BookmarkCategory, BookmarksData } from './parser-core.ts';
import type { UpsertBookmarksNavResult } from './writer.ts';

const { parseBookmarks: parseCore } = require('./parser-core.ts') as {
  parseBookmarks: (html: string, logger?: ParserLoggerLike) => BookmarksData;
};
const { generateBookmarksYaml } = require('./serializer.ts') as {
  generateBookmarksYaml: (bookmarks: { categories: unknown[] }) => string | null;
};
const { upsertBookmarksNavInSiteYml } = require('./writer.ts') as {
  upsertBookmarksNavInSiteYml: (siteYmlPath: string) => UpsertBookmarksNavResult;
};
const { loadModularConfig } = require('../config/resolver.ts') as {
  loadModularConfig: (dirPath: string) => Record<string, unknown> | null;
};
const { getConfigValidationErrors } = require('../config/validator.ts') as {
  getConfigValidationErrors: (config: unknown) => Array<{ path: string; message: string }>;
};
const { scanBookmarkInput, sha256Buffer, DEFAULT_BOOKMARKS_DIR } = require('./input-scan.cjs') as {
  scanBookmarkInput: (rootDir: string) => InputScanResult;
  sha256Buffer: (buffer: Buffer) => string;
  DEFAULT_BOOKMARKS_DIR: string;
};
const { RESULT_SCHEMA_VERSION, DEFAULT_RESULT_FILE, removeResultFile, writeResultFile } =
  require('./result.cjs') as {
    RESULT_SCHEMA_VERSION: number;
    DEFAULT_RESULT_FILE: string;
    removeResultFile: (rootDir: string, resultFileRel: string) => void;
    writeResultFile: (rootDir: string, resultFileRel: string, result: ImportResult) => void;
  };

type ParserLoggerLike = {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>) => void;
};

type ScanDiagnostic = { code: string; message: string; path?: string };
type InputScanResult =
  | { status: 'none' }
  | { status: 'found'; file: string; files: string[] }
  | {
      status: 'error';
      code: string;
      message: string;
      files: string[];
      diagnostics: ScanDiagnostic[];
    };

type ImportDiagnostic = {
  code: string;
  message: string;
  path?: string;
  steps?: string[];
};

type ImportResult = {
  schemaVersion: number;
  status: 'pending' | 'skipped' | 'succeeded' | 'failed';
  baseCommit: string | null;
  input: { file: string; sha256: string; bytes: number } | null;
  counts: { valid: number; skipped: number; truncated: number };
  outputs: { bookmarksYml: string | null; siteYml: string | null };
  changedFiles: string[];
  configInitialized: boolean;
  diagnostics: ImportDiagnostic[];
};

type ConfigValidationIssue = { path: string; message: string };
type ConfigValidation = { ok: boolean; issues: ConfigValidationIssue[] };

type ImportHooks = {
  parse: (html: string) => BookmarksData;
  serialize: (bookmarks: { categories: unknown[] }) => string | null;
  upsertNav: (siteYmlPath: string) => UpsertBookmarksNavResult;
  writeFile: (filePath: string, content: Buffer) => void;
  validateConfig: (stagingDir: string) => ConfigValidation;
};

type ImportRunOptions = {
  rootDir?: string;
  resultFile?: string;
  hooks?: Partial<ImportHooks>;
};

type ImportRunOutcome = { exitCode: number; result: ImportResult };

const log = createLogger('import-bookmarks');

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readGitHead(rootDir: string): string | null {
  try {
    const output = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^[0-9a-f]{40}$/i.test(output) ? output.toLowerCase() : null;
  } catch {
    return null;
  }
}

function pathExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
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

let tempFileCounter = 0;

function atomicWriteFile(filePath: string, content: Buffer): void {
  const tmpPath = `${filePath}.menav-tmp-${process.pid}-${tempFileCounter++}`;
  fs.writeFileSync(tmpPath, content);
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

function defaultValidateConfig(stagingDir: string): ConfigValidation {
  try {
    const config = loadModularConfig(stagingDir);
    if (!config) {
      return { ok: false, issues: [{ path: '$', message: '配置目录无法加载' }] };
    }
    const issues = getConfigValidationErrors(config);
    return { ok: issues.length === 0, issues };
  } catch (error) {
    if (error instanceof ConfigError) {
      return {
        ok: false,
        issues: [
          { path: '$', message: error.message },
          ...(error.suggestions || []).map((message) => ({ path: '$', message })),
        ],
      };
    }
    return { ok: false, issues: [{ path: '$', message: getErrorMessage(error) }] };
  }
}

// 解析日志只保留消息本身，避免把文件夹名等书签标题信息写进日志。
const parserLogger: ParserLoggerLike = {
  info: () => {},
  warn: (message) => log.warn(message),
  error: (message) => log.error(message),
};

function normalizeCategories(categories: BookmarkCategory[]): {
  categories: BookmarkCategory[];
  valid: number;
  skipped: number;
} {
  let valid = 0;
  let skipped = 0;

  const walk = (nodes: BookmarkCategory[]): BookmarkCategory[] => {
    const result: BookmarkCategory[] = [];
    for (const node of nodes) {
      const next: BookmarkCategory = { ...node };
      if (Array.isArray(node.sites)) {
        const sites = [];
        for (const site of node.sites) {
          const name = typeof site?.name === 'string' ? site.name.trim() : '';
          const url = typeof site?.url === 'string' ? site.url.trim() : '';
          if (!name || !url) {
            skipped += 1;
            continue;
          }
          sites.push({ ...site, name, url });
          valid += 1;
        }
        if (sites.length > 0) next.sites = sites;
        else delete next.sites;
      }

      for (const key of ['subcategories', 'groups', 'subgroups'] as const) {
        const children = node[key];
        if (Array.isArray(children)) {
          const filtered = walk(children);
          if (filtered.length > 0) next[key] = filtered;
          else delete next[key];
        }
      }

      const hasContent = Boolean(
        (next.sites && next.sites.length > 0) ||
        (next.subcategories && next.subcategories.length > 0) ||
        (next.groups && next.groups.length > 0) ||
        (next.subgroups && next.subgroups.length > 0)
      );
      if (hasContent) result.push(next);
    }
    return result;
  };

  const filtered = walk(categories);
  return { categories: filtered, valid, skipped };
}

function listFilesRecursive(dirPath: string, prefix = ''): string[] {
  const files: string[] = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(absPath, rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

const NAV_REPAIR_STEPS = [
  '打开 config/user/site.yml',
  '确保 navigation 是块序列写法（每个导航项单独一行并以 - 开头）',
  '在 navigation 中包含以下条目：',
  '  - name: 书签',
  '    icon: fas fa-bookmark',
  '    id: bookmarks',
  '保存后重新运行 npm run import-bookmarks',
];

function navigationFailureDiagnostic(navResult: UpsertBookmarksNavResult): ImportDiagnostic | null {
  if (navResult.updated) return null;
  if (navResult.reason === 'already_present') return null;
  if (navResult.reason === 'flow_navigation_not_supported') {
    return {
      code: 'navigation_flow_not_supported',
      message: 'site.yml 的 navigation 使用内联（flow）写法，无法自动插入书签入口，请手动修复',
      path: 'config/user/site.yml',
      steps: NAV_REPAIR_STEPS,
    };
  }
  if (navResult.reason === 'navigation_not_array') {
    return {
      code: 'navigation_not_array',
      message: 'site.yml 的 navigation 不是数组，无法自动更新书签导航，请手动修复',
      path: 'config/user/site.yml',
      steps: NAV_REPAIR_STEPS,
    };
  }
  if (navResult.reason === 'site_yml_not_object') {
    return {
      code: 'site_yml_not_object',
      message: 'site.yml 顶层不是对象，无法自动更新书签导航，请手动修复',
      path: 'config/user/site.yml',
      steps: NAV_REPAIR_STEPS,
    };
  }
  if (navResult.reason === 'error') {
    return {
      code: 'navigation_update_failed',
      message: `更新书签导航失败：${getErrorMessage(navResult.error)}`,
      path: 'config/user/site.yml',
      steps: NAV_REPAIR_STEPS,
    };
  }
  return {
    code: 'navigation_update_failed',
    message: '更新书签导航失败',
    path: 'config/user/site.yml',
    steps: NAV_REPAIR_STEPS,
  };
}

function runBookmarkImport(options: ImportRunOptions = {}): ImportRunOutcome {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const resultFileRel =
    options.resultFile ?? process.env.MENAV_BOOKMARK_RESULT_FILE ?? DEFAULT_RESULT_FILE;
  const hooks: ImportHooks = {
    parse: (html) => parseCore(html, parserLogger),
    serialize: (bookmarks) => generateBookmarksYaml(bookmarks),
    upsertNav: (siteYmlPath) => upsertBookmarksNavInSiteYml(siteYmlPath),
    writeFile: atomicWriteFile,
    validateConfig: defaultValidateConfig,
    ...options.hooks,
  };

  removeResultFile(rootDir, resultFileRel);

  const result: ImportResult = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    status: 'pending',
    baseCommit: readGitHead(rootDir),
    input: null,
    counts: { valid: 0, skipped: 0, truncated: 0 },
    outputs: { bookmarksYml: null, siteYml: null },
    changedFiles: [],
    configInitialized: false,
    diagnostics: [],
  };

  const finish = (status: ImportResult['status'], exitCode: number): ImportRunOutcome => {
    result.status = status;
    try {
      writeResultFile(rootDir, resultFileRel, result);
    } catch (error) {
      log.error('写入导入结果文件失败', { path: resultFileRel, message: getErrorMessage(error) });
      return { exitCode: 1, result };
    }
    return { exitCode, result };
  };

  const fail = (
    code: string,
    message: string,
    extra: Partial<ImportDiagnostic> = {}
  ): ImportRunOutcome => {
    result.diagnostics.push({ code, message, ...extra });
    return finish('failed', 1);
  };

  try {
    const scan = scanBookmarkInput(rootDir);
    if (scan.status === 'none') {
      result.diagnostics.push({
        code: 'no_input',
        message: `未找到书签 HTML 文件，跳过导入（${DEFAULT_BOOKMARKS_DIR}/）`,
      });
      return finish('skipped', 0);
    }
    if (scan.status === 'error') {
      for (const diagnostic of scan.diagnostics) {
        result.diagnostics.push({
          code: diagnostic.code,
          message: diagnostic.message,
          path: diagnostic.path,
        });
      }
      return finish('failed', 1);
    }

    const inputRel = scan.file;
    let inputBuffer: Buffer;
    try {
      inputBuffer = fs.readFileSync(path.resolve(rootDir, inputRel));
    } catch {
      return fail('input_read_failed', '读取书签 HTML 文件失败，未修改任何文件', {
        path: inputRel,
      });
    }
    result.input = { file: inputRel, sha256: sha256Buffer(inputBuffer), bytes: inputBuffer.length };

    let parsed: BookmarksData;
    try {
      parsed = hooks.parse(inputBuffer.toString('utf8'));
    } catch {
      return fail('parse_failed', '解析书签 HTML 失败，未修改任何文件', { path: inputRel });
    }
    const normalized = normalizeCategories(parsed.categories || []);
    result.counts = {
      valid: normalized.valid,
      skipped: normalized.skipped,
      truncated: typeof parsed.truncated === 'number' ? parsed.truncated : 0,
    };
    if (normalized.valid === 0 || normalized.categories.length === 0) {
      return fail('no_valid_links', '书签 HTML 中未找到可导入的有效链接，未修改任何文件', {
        path: inputRel,
      });
    }

    let yamlContent: string | null;
    try {
      yamlContent = hooks.serialize({ categories: normalized.categories });
    } catch {
      return fail('serialize_failed', '生成书签 YAML 失败，未修改任何文件');
    }
    if (typeof yamlContent !== 'string' || yamlContent.trim() === '') {
      return fail('serialize_failed', '生成书签 YAML 失败，未修改任何文件');
    }

    const userConfigDir = path.join(rootDir, 'config', 'user');
    const defaultConfigDir = path.join(rootDir, 'config', '_default');
    const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-bookmark-import-'));
    const stagingConfigDir = path.join(stagingRoot, 'config');

    try {
      let configInitialized = false;
      if (pathExists(userConfigDir)) {
        const stat = fs.lstatSync(userConfigDir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          return fail('config_dir_invalid', 'config/user 不是普通目录，未修改任何文件', {
            path: 'config/user',
          });
        }
        fs.cpSync(userConfigDir, stagingConfigDir, { recursive: true });
      } else if (pathExists(defaultConfigDir)) {
        const stat = fs.lstatSync(defaultConfigDir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          return fail('config_dir_invalid', 'config/_default 不是普通目录，未修改任何文件', {
            path: 'config/_default',
          });
        }
        fs.cpSync(defaultConfigDir, stagingConfigDir, { recursive: true });
        configInitialized = true;
      } else {
        return fail(
          'config_missing',
          '未找到 config/user 或 config/_default，无法生成完整用户配置'
        );
      }
      result.configInitialized = configInitialized;

      const stagedSiteYml = path.join(stagingConfigDir, 'site.yml');
      if (!isRegularFile(stagedSiteYml)) {
        return fail('site_yml_missing', '配置目录缺少 site.yml，无法更新书签导航', {
          path: configInitialized ? 'config/_default/site.yml' : 'config/user/site.yml',
          steps: NAV_REPAIR_STEPS,
        });
      }

      const stagedPagesDir = path.join(stagingConfigDir, 'pages');
      fs.mkdirSync(stagedPagesDir, { recursive: true });
      fs.writeFileSync(path.join(stagedPagesDir, 'bookmarks.yml'), yamlContent, 'utf8');

      const originalSiteContent = fs.readFileSync(stagedSiteYml);
      let navResult: UpsertBookmarksNavResult;
      try {
        navResult = hooks.upsertNav(stagedSiteYml);
      } catch (error) {
        navResult = { updated: false, reason: 'error', error };
      }
      const navDiagnostic = navigationFailureDiagnostic(navResult);
      if (navDiagnostic) {
        result.diagnostics.push(navDiagnostic);
        return finish('failed', 1);
      }
      const siteChanged = !fs.readFileSync(stagedSiteYml).equals(originalSiteContent);

      let validation: ConfigValidation;
      try {
        validation = hooks.validateConfig(stagingConfigDir);
      } catch (error) {
        validation = { ok: false, issues: [{ path: '$', message: getErrorMessage(error) }] };
      }
      if (!validation.ok) {
        result.diagnostics.push({
          code: 'config_validation_failed',
          message: '生成的用户配置未通过配置检查，未修改任何文件',
        });
        for (const issue of validation.issues.slice(0, 20)) {
          result.diagnostics.push({
            code: 'config_validation_issue',
            message: `${issue.path}: ${issue.message}`,
          });
        }
        return finish('failed', 1);
      }

      const applyTargets: Array<{ relToUser: string; content: Buffer }> = [];
      if (configInitialized) {
        for (const rel of listFilesRecursive(stagingConfigDir)) {
          applyTargets.push({
            relToUser: rel,
            content: fs.readFileSync(path.join(stagingConfigDir, ...rel.split('/'))),
          });
        }
      } else {
        const candidates = ['pages/bookmarks.yml', ...(siteChanged ? ['site.yml'] : [])];
        for (const rel of candidates) {
          const stagedAbs = path.join(stagingConfigDir, ...rel.split('/'));
          if (!isRegularFile(stagedAbs)) continue;
          const stagedContent = fs.readFileSync(stagedAbs);
          const targetAbs = path.join(userConfigDir, ...rel.split('/'));
          if (pathExists(targetAbs)) {
            const targetStat = fs.lstatSync(targetAbs);
            if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
              return fail('target_not_regular_file', `目标文件不是普通文件：config/user/${rel}`, {
                path: `config/user/${rel}`,
              });
            }
            if (fs.readFileSync(targetAbs).equals(stagedContent)) continue;
          }
          applyTargets.push({ relToUser: rel, content: stagedContent });
        }
      }

      const createdDirs: string[] = [];
      const written: Array<{ absPath: string; previous: Buffer | null }> = [];

      const ensureDirTracked = (dirPath: string): void => {
        const missing: string[] = [];
        let current = dirPath;
        while (!pathExists(current)) {
          missing.push(current);
          const parent = path.dirname(current);
          if (parent === current) break;
          current = parent;
        }
        for (const dir of missing.reverse()) {
          fs.mkdirSync(dir);
          createdDirs.push(dir);
        }
      };

      try {
        for (const target of applyTargets) {
          const targetAbs = path.join(userConfigDir, ...target.relToUser.split('/'));
          let previous: Buffer | null = null;
          if (pathExists(targetAbs)) {
            const stat = fs.lstatSync(targetAbs);
            if (stat.isSymbolicLink() || !stat.isFile()) {
              throw new Error(`目标文件不是普通文件：config/user/${target.relToUser}`);
            }
            previous = fs.readFileSync(targetAbs);
          }
          ensureDirTracked(path.dirname(targetAbs));
          hooks.writeFile(targetAbs, target.content);
          written.push({ absPath: targetAbs, previous });
        }
      } catch (error) {
        const rollbackErrors: string[] = [];
        for (const item of written.reverse()) {
          try {
            if (item.previous === null) {
              fs.rmSync(item.absPath, { force: true });
            } else {
              fs.writeFileSync(item.absPath, item.previous);
            }
          } catch (rollbackError) {
            rollbackErrors.push(getErrorMessage(rollbackError));
          }
        }
        for (const dir of createdDirs.reverse()) {
          try {
            fs.rmdirSync(dir);
          } catch {
            // 目录非空或已被删除时保留，避免掩盖回滚主流程。
          }
        }
        result.diagnostics.push({
          code: 'apply_failed',
          message: `写入用户配置失败，已回滚本次改动：${getErrorMessage(error)}`,
        });
        if (rollbackErrors.length > 0) {
          result.diagnostics.push({
            code: 'rollback_failed',
            message: `回滚时发生错误：${rollbackErrors.join('; ')}`,
          });
        }
        return finish('failed', 1);
      }

      result.changedFiles = applyTargets.map((target) => `config/user/${target.relToUser}`);
      result.outputs = {
        bookmarksYml: 'config/user/pages/bookmarks.yml',
        siteYml: isRegularFile(path.join(stagingConfigDir, 'site.yml'))
          ? 'config/user/site.yml'
          : null,
      };
      return finish('succeeded', 0);
    } finally {
      fs.rmSync(stagingRoot, { recursive: true, force: true });
    }
  } catch (error) {
    result.diagnostics.push({
      code: 'unexpected_error',
      message: `书签导入发生未预期错误，未修改任何文件：${getErrorMessage(error)}`,
    });
    return finish('failed', 1);
  }
}

export { runBookmarkImport };
export type { ImportDiagnostic, ImportHooks, ImportResult, ImportRunOptions, ImportRunOutcome };
