import * as fs from 'node:fs';
import * as path from 'node:path';
import yaml from 'js-yaml';

import { getPageIdIssue, normalizePageId } from './page-id.ts';
import { findNavigationPageMismatches, getNavigationPageIds } from './resolver.ts';
import { getConfigValidationErrors } from './validator.ts';

type AnyRecord = Record<string, unknown>;

export type ConfigDiagnosticSeverity = 'error' | 'warning';

export type ConfigDiagnosticCode =
  | 'missing-config-dir'
  | 'missing-site'
  | 'missing-pages-dir'
  | 'missing-page-file'
  | 'hidden-page-missing-config'
  | 'duplicate-navigation-id'
  | 'typo-navigation-id'
  | 'orphan-page'
  | 'invalid-page-id'
  | 'legacy-config'
  | 'invalid-yaml'
  | 'invalid-field';

export type ConfigDiagnostic = {
  severity: ConfigDiagnosticSeverity;
  code: ConfigDiagnosticCode;
  /** 相对路径或传入目录的可移植路径，指向需要修改的文件。 */
  file: string;
  /** 文件内字段路径；文件级问题为 '-'。 */
  field: string;
  /** 关联的 navigation.id（能确定时填写）。 */
  navigationId?: string;
  /** 关联的页面 id（能确定时填写）。 */
  pageId?: string;
  reason: string;
  /** 可直接粘贴的最小修复片段或明确的修复动作。 */
  fix: string;
};

type LoadedYaml = { ok: true; value: unknown } | { ok: false; message: string };

type DiagnosticOptions = {
  /** 检查旧版单文件配置时的仓库根目录，默认当前工作目录。 */
  rootDir?: string;
};

type ParsedPage = {
  id: string;
  value: unknown;
  parseError?: string;
};

const LEGACY_CONFIG_FILES = ['config.yml', 'config.yaml', 'navigation.yml'];

function isRecord(value: unknown): value is AnyRecord {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function toPortablePath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function readYamlFile(filePath: string): LoadedYaml {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const docs = yaml.loadAll(content);
    return { ok: true, value: docs.length > 0 ? docs[0] : undefined };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function getNavigationIndexMap(navigation: unknown): Map<string, number> {
  const indexById = new Map<string, number>();
  if (!Array.isArray(navigation)) return indexById;

  navigation.forEach((item, index) => {
    if (!isRecord(item)) return;
    const id = normalizePageId(item.id);
    if (id && !indexById.has(id)) indexById.set(id, index);
  });
  return indexById;
}

function getNavigationName(
  navigation: unknown,
  index: number | undefined,
  fallback: string
): string {
  if (!Array.isArray(navigation) || index === undefined) return fallback;
  const item = navigation[index];
  if (!isRecord(item)) return fallback;
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  return name || fallback;
}

function getNavigationHidden(navigation: unknown, index: number | undefined): boolean {
  if (!Array.isArray(navigation) || index === undefined) return false;
  const item = navigation[index];
  return isRecord(item) && item.hidden === true;
}

function buildTypeFixSnippet(field: string): string {
  const leaf =
    field
      .split('.')
      .pop()
      ?.replace(/\[\d+\]/g, '') ?? '';
  const hints: Record<string, string> = {
    url: 'url: https://example.com',
    external: 'external: true',
    hidden: 'hidden: true',
    isActive: 'isActive: false',
    active: 'active: false',
    name: 'name: 常用',
    icon: 'icon: fas fa-link',
    id: 'id: common',
    title: 'title: 常用',
    subtitle: 'subtitle: 常用网站',
    description: 'description: 站点描述',
    template: 'template: page',
    source: 'source: system',
    mode: 'mode: manual',
    region: 'region: cn',
    preload: 'preload: false',
    foldable: 'foldable: true',
    allowedSchemes: 'allowedSchemes: [http, https, mailto, tel]',
  };
  return hints[leaf] ?? `# 按字段类型修正：${field}`;
}

function buildSchemaIssueFix(file: string, field: string, message: string): string {
  if (message.includes('页面 id 重复')) {
    return '# 删除或重命名重复的 navigation 项，使 id 唯一\nnavigation:\n  - id: common\n    name: 常用';
  }
  if (message.includes('不支持的字段')) {
    const key = field.split('.').pop() ?? field;
    return `# 删除 ${file} 中不支持的字段：${key}`;
  }
  if (
    message.includes('页面 id 不能为空') ||
    message.includes('页面 id 只能使用') ||
    message.includes('保留字') ||
    message.includes('请将文件改名为')
  ) {
    return 'navigation:\n  - id: common\n    name: 常用';
  }
  if (message.includes('页面顶层 sites')) {
    return 'categories:\n  - name: 常用\n    sites: []';
  }
  return buildTypeFixSnippet(field);
}

function mapSchemaIssues(
  dirPath: string,
  config: AnyRecord,
  pageIds: Set<string>
): ConfigDiagnostic[] {
  const siteFile = toPortablePath(path.join(dirPath, 'site.yml'));
  const navigation = config.navigation;
  const navigationIds = getNavigationPageIds(navigation);
  const diagnostics: ConfigDiagnostic[] = [];

  getConfigValidationErrors(config).forEach((issue) => {
    const fullPath = issue.path;
    let file = siteFile;
    let field = fullPath;
    let navigationId: string | undefined;
    let pageId: string | undefined;

    const navigationMatch = /^navigation\[(\d+)\](?:\.(.+))?$/.exec(fullPath);
    if (navigationMatch) {
      const index = Number(navigationMatch[1]);
      field = fullPath;
      if (Array.isArray(navigation) && isRecord(navigation[index])) {
        const rawId = normalizePageId(navigation[index].id);
        if (rawId) {
          navigationId = rawId;
          if (pageIds.has(rawId)) pageId = rawId;
        }
      }
    } else if (fullPath.startsWith('pages.')) {
      const rest = fullPath.slice('pages.'.length);
      const match = /^([^.[]+)(?:\.(.+))?$/.exec(rest);
      pageId = match ? match[1] : rest;
      field = match && match[2] ? match[2] : '-';
      file = toPortablePath(path.join(dirPath, 'pages', `${pageId}.yml`));
      if (navigationIds.has(pageId)) navigationId = pageId;
    } else if (fullPath.startsWith('site.')) {
      field = fullPath.slice('site.'.length);
    } else {
      field = fullPath;
    }

    const isDuplicate = issue.message.includes('页面 id 重复');
    diagnostics.push({
      severity: 'error',
      code: isDuplicate ? 'duplicate-navigation-id' : 'invalid-field',
      file,
      field,
      ...(navigationId ? { navigationId } : {}),
      ...(pageId ? { pageId } : {}),
      reason: issue.message,
      fix: buildSchemaIssueFix(file, field, issue.message),
    });
  });

  return diagnostics;
}

function collectPageFiles(dirPath: string): {
  pages: ParsedPage[];
  diagnostics: ConfigDiagnostic[];
} {
  const pagesPath = path.join(dirPath, 'pages');
  const diagnostics: ConfigDiagnostic[] = [];
  if (!fs.existsSync(pagesPath) || !fs.statSync(pagesPath).isDirectory()) {
    return { pages: [], diagnostics };
  }

  const pages: ParsedPage[] = [];
  const files = fs
    .readdirSync(pagesPath)
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .sort();

  files.forEach((file) => {
    const filePath = path.join(pagesPath, file);
    const id = path.basename(file, path.extname(file));
    const portableFile = toPortablePath(filePath);
    const idIssue = getPageIdIssue(id);
    if (idIssue) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-page-id',
        file: portableFile,
        field: '-',
        pageId: id,
        reason: `${idIssue}；页面配置文件名无效`,
        fix: `# 将文件改名为 pages/<id>.yml（id 需匹配 ^[a-z][a-z0-9-]*$）\n# 例如：pages/common.yml`,
      });
      return;
    }

    const loaded = readYamlFile(filePath);
    if (!loaded.ok) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-yaml',
        file: portableFile,
        field: '-',
        pageId: id,
        reason: `YAML 解析失败：${loaded.message.split('\n')[0]}`,
        fix: 'title: 常用\ntemplate: page\ncategories: []',
      });
      pages.push({ id, value: {}, parseError: loaded.message });
      return;
    }
    pages.push({ id, value: loaded.value });
  });

  return { pages, diagnostics };
}

function collectLegacyDiagnostics(rootDir: string): ConfigDiagnostic[] {
  const legacyFiles = LEGACY_CONFIG_FILES.filter((file) => fs.existsSync(path.join(rootDir, file)));
  if (legacyFiles.length === 0) return [];

  const hasModularConfig =
    fs.existsSync(path.join(rootDir, 'config', 'user')) ||
    fs.existsSync(path.join(rootDir, 'config', '_default'));
  return legacyFiles.map((file) => ({
    severity: hasModularConfig ? 'warning' : 'error',
    code: 'legacy-config',
    file,
    field: '-',
    reason: '本版本不再读取旧版单文件配置（config.yml / config.yaml）或 navigation.yml',
    fix: [
      '# 运行 npm run init-config -- --template minimal 创建 config/user/',
      '# 将原 navigation 迁入 config/user/site.yml：',
      'navigation:',
      '  - id: common',
      '    name: 常用',
      '# 将页面内容写入 config/user/pages/<id>.yml；迁移示例见 docs/migrations/2026-12-31.md',
    ].join('\n'),
  }));
}

/**
 * 只读检查配置目录，返回结构化诊断，不写文件、不抛出可预期的配置错误。
 * 运行时加载仍由 resolver/validator 负责；这里复用同一套 schema 与错字/目录诊断逻辑。
 */
export function diagnoseConfigDirectory(
  dirPath: string,
  options: DiagnosticOptions = {}
): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : process.cwd();
  const resolvedDir = path.resolve(dirPath);
  const portableDir = toPortablePath(dirPath);

  diagnostics.push(...collectLegacyDiagnostics(rootDir));

  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    diagnostics.push({
      severity: 'error',
      code: 'missing-config-dir',
      file: portableDir,
      field: '-',
      reason: '配置目录不存在',
      fix: 'npm run init-config -- --template minimal',
    });
    return diagnostics;
  }

  const sitePath = path.join(resolvedDir, 'site.yml');
  const portableSite = toPortablePath(path.join(dirPath, 'site.yml'));
  let siteConfig: unknown = {};
  let siteLoaded = false;

  if (!fs.existsSync(sitePath)) {
    diagnostics.push({
      severity: 'error',
      code: 'missing-site',
      file: portableSite,
      field: 'site.yml',
      reason: '缺少 site.yml，无法读取站点信息与 navigation',
      fix: [
        'title: 我的导航',
        'navigation:',
        '  - id: common',
        '    name: 常用',
        '  - id: bookmarks',
        '    name: 书签',
      ].join('\n'),
    });
  } else {
    const loaded = readYamlFile(sitePath);
    if (!loaded.ok) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-yaml',
        file: portableSite,
        field: '-',
        reason: `YAML 解析失败：${loaded.message.split('\n')[0]}`,
        fix: 'title: 我的导航\nnavigation:\n  - id: common\n    name: 常用',
      });
    } else if (!isRecord(loaded.value)) {
      diagnostics.push({
        severity: 'error',
        code: 'invalid-yaml',
        file: portableSite,
        field: '-',
        reason: 'site.yml 必须是 YAML 映射对象',
        fix: 'title: 我的导航\nnavigation:\n  - id: common\n    name: 常用',
      });
    } else {
      siteConfig = loaded.value;
      siteLoaded = true;
    }
  }

  const pagesDir = path.join(resolvedDir, 'pages');
  const portablePagesDir = toPortablePath(path.join(dirPath, 'pages'));
  const hasPagesDir = fs.existsSync(pagesDir) && fs.statSync(pagesDir).isDirectory();
  if (!hasPagesDir) {
    diagnostics.push({
      severity: 'error',
      code: 'missing-pages-dir',
      file: portablePagesDir,
      field: 'pages/',
      reason: '缺少 pages/ 目录，navigation 中的页面没有配置文件',
      fix: [
        '# 新建 pages/common.yml：',
        'title: 常用',
        'template: page',
        'categories: []',
        '# 新建 pages/bookmarks.yml：',
        'title: 书签',
        'template: bookmarks',
        'categories: []',
      ].join('\n'),
    });
  }

  const { pages, diagnostics: pageFileDiagnostics } = hasPagesDir
    ? collectPageFiles(resolvedDir)
    : { pages: [], diagnostics: [] };
  diagnostics.push(...pageFileDiagnostics);

  if (!siteLoaded) {
    return diagnostics;
  }

  const siteRecord = siteConfig as AnyRecord;
  const config: AnyRecord = {
    site: siteRecord,
    navigation: [],
    fonts: {},
    profile: {},
    social: [],
    categories: [],
    pages: {},
  };
  if (siteRecord.fonts) config.fonts = siteRecord.fonts;
  if (siteRecord.profile) config.profile = siteRecord.profile;
  if (siteRecord.social) config.social = siteRecord.social;
  if (siteRecord.icons) config.icons = siteRecord.icons;
  if (siteRecord.navigation) config.navigation = siteRecord.navigation;

  const pageMap: AnyRecord = {};
  const pageIds = new Set<string>();
  pages.forEach((page) => {
    pageIds.add(page.id);
    pageMap[page.id] = page.value;
  });
  config.pages = pageMap;

  diagnostics.push(...mapSchemaIssues(dirPath, config, pageIds));

  const navigationIsInvalidType =
    siteRecord.navigation !== undefined && !Array.isArray(siteRecord.navigation);
  if (navigationIsInvalidType) return diagnostics;

  const navigation = config.navigation;
  const navigationIndex = getNavigationIndexMap(navigation);
  const { typoPairs, unpairedMissingPageIds, unpairedHiddenPageIds } = findNavigationPageMismatches(
    config,
    pageIds
  );

  typoPairs.forEach((pair) => {
    const index = navigationIndex.get(pair.navigationId);
    const field = index === undefined ? 'navigation[].id' : `navigation[${index}].id`;
    const name = getNavigationName(navigation, index, pair.pageId);
    diagnostics.push({
      severity: 'warning',
      code: 'typo-navigation-id',
      file: portableSite,
      field,
      navigationId: pair.navigationId,
      pageId: pair.pageId,
      reason: 'navigation id 与页面文件名疑似不一致，页面不会显示或同步',
      fix: `# 将 ${field} 改为 ${pair.pageId}\nnavigation:\n  - id: ${pair.pageId}\n    name: ${name}`,
    });
  });

  unpairedMissingPageIds.forEach((id) => {
    const index = navigationIndex.get(id);
    const field = index === undefined ? 'navigation[].id' : `navigation[${index}].id`;
    const hidden = getNavigationHidden(navigation, index);
    const name = getNavigationName(navigation, index, id);
    diagnostics.push({
      severity: 'warning',
      code: hidden ? 'hidden-page-missing-config' : 'missing-page-file',
      file: portableSite,
      field,
      navigationId: id,
      reason: hidden
        ? `隐藏页 navigation 项没有对应 pages/${id}.yml，页面内容为空`
        : `navigation 中的 id 没有对应 pages/${id}.yml，将使用空页面回退`,
      fix: `# 新建 pages/${id}.yml（或从 site.yml 的 navigation 中移除该项）\ntitle: ${name}\ntemplate: page\ncategories: []`,
    });
  });

  unpairedHiddenPageIds.forEach((id) => {
    diagnostics.push({
      severity: 'error',
      code: 'orphan-page',
      file: toPortablePath(path.join(dirPath, 'pages', `${id}.yml`)),
      field: 'navigation[].id',
      navigationId: id,
      pageId: id,
      reason: '页面配置未在 navigation 中声明，构建会报错',
      fix: [
        `# 在 site.yml 的 navigation 中添加（隐藏页保留 hidden: true）；或删除 pages/${id}.yml`,
        'navigation:',
        `  - id: ${id}`,
        `    name: ${id}`,
        '    hidden: true',
      ].join('\n'),
    });
  });

  return diagnostics;
}

export function getConfigDiagnosticErrors(diagnostics: ConfigDiagnostic[]): ConfigDiagnostic[] {
  return diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
}

export function formatConfigDiagnostic(diagnostic: ConfigDiagnostic): string {
  const lines = [
    `[${diagnostic.severity}] ${diagnostic.code}: ${diagnostic.reason}`,
    `  文件：${diagnostic.file}`,
    `  字段：${diagnostic.field}`,
  ];
  if (diagnostic.navigationId) lines.push(`  navigation.id：${diagnostic.navigationId}`);
  if (diagnostic.pageId) lines.push(`  页面：${diagnostic.pageId}`);
  lines.push('  最小修复片段：');
  diagnostic.fix.split('\n').forEach((line) => lines.push(`    ${line}`));
  return lines.join('\n');
}

export function validateConfigDirectory(dirPath: string): ConfigDiagnostic[] {
  return getConfigDiagnosticErrors(diagnoseConfigDirectory(dirPath));
}
