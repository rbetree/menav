import fs from 'node:fs';
import path from 'node:path';

import yaml from 'js-yaml';

import { createLogger, isVerbose, startTimer } from '../src/lib/logging/logger.ts';
import { getPageIdIssue } from '../src/lib/config/page-id.ts';
import { ensureSupportedNodeVersion } from './lib/node-version.ts';

const log = createLogger('backend:export-yaml');

/**
 * 把动态后台导出 JSON(GET /api/export 或历史快照)还原为 config/user/ YAML,
 * 打通「动态 → 静态」迁移。映射与 scripts/lib/seed.ts 的正向转换互逆:
 * 页面 label/navigation、分类 label/kind、站点字段与 metadata 展开回原结构。
 * 图片 assets(base64)写回仓库相对路径;externalData 是衍生缓存,不导出。
 */

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
}

function siteToYaml(site: JsonObject): JsonObject {
  const metadata = asObject(site.metadata);
  const out: JsonObject = { ...metadata };
  out.name = site.name;
  out.url = site.url;
  if (site.description) out.description = site.description;
  if (site.icon) out.icon = site.icon;
  if (site.faviconUrl) out.faviconUrl = site.faviconUrl;
  if (site.external === false) out.external = false;
  return out;
}

function categoryToYaml(category: JsonObject): JsonObject {
  const metadata = asObject(category.metadata);
  const out: JsonObject = { ...metadata, name: category.label };
  if (category.foldable === false) out.foldable = false;
  const sites = Array.isArray(category.sites) ? category.sites.map((s) => asObject(s)) : [];
  const normal = sites.filter((s) => s.kind !== 'items').map(siteToYaml);
  const items = sites.filter((s) => s.kind === 'items').map(siteToYaml);
  if (normal.length) out.sites = normal;
  if (items.length) out.items = items;
  const children = Array.isArray(category.categories)
    ? category.categories.map((c) => asObject(c))
    : [];
  for (const kind of ['subcategories', 'groups', 'subgroups'] as const) {
    const group = children.filter((c) => c.kind === kind).map(categoryToYaml);
    if (group.length) out[kind] = group;
  }
  return out;
}

export interface ExportYamlResult {
  files: string[];
  assets: string[];
}

export function exportSnapshotToYaml(
  snapshot: JsonObject,
  outDir: string,
  repoRoot: string
): ExportYamlResult {
  const settings = asObject(snapshot.settings);
  const site = settings.site ? asObject(JSON.parse(String(settings.site))) : {};
  const pages = Array.isArray(snapshot.pages) ? snapshot.pages.map((p) => asObject(p)) : [];
  if (pages.length === 0) throw new Error('导出 JSON 中没有页面，无法还原配置');
  const pageIds = new Set<string>();
  for (const page of pages) {
    const id = page.id;
    const issue = getPageIdIssue(id);
    if (issue) throw new Error(`导出 JSON 的页面 id 无效：${String(id ?? '')}（${issue}）`);
    const pageId = String(id);
    if (pageIds.has(pageId)) throw new Error(`导出 JSON 存在重复页面 id：${pageId}`);
    pageIds.add(pageId);
  }

  const files: string[] = [];
  const assets: string[] = [];
  fs.mkdirSync(path.join(outDir, 'pages'), { recursive: true });

  const navigation = pages.map((page) => ({
    ...asObject(page.navigation),
    name: page.label,
    id: page.id,
    ...(page.hidden ? { hidden: true } : {}),
  }));
  const siteYaml = { ...site, navigation };
  fs.writeFileSync(path.join(outDir, 'site.yml'), yaml.dump(siteYaml, { lineWidth: -1 }), 'utf8');
  files.push('site.yml');

  for (const page of pages) {
    const metadata = asObject(page.metadata);
    const pageYaml: JsonObject = { ...metadata };
    if (page.template) pageYaml.template = page.template;
    const categories = Array.isArray(page.categories)
      ? page.categories.map((c) => asObject(c))
      : [];
    if (categories.length) pageYaml.categories = categories.map(categoryToYaml);
    const name = `pages/${String(page.id)}.yml`;
    fs.writeFileSync(path.join(outDir, name), yaml.dump(pageYaml, { lineWidth: -1 }), 'utf8');
    files.push(name);
  }

  // 图片按种子里的仓库相对路径写回;路径必须留在仓库内。
  if (settings.assets) {
    const parsed = asObject(JSON.parse(String(settings.assets)));
    for (const [assetPath, data] of Object.entries(parsed)) {
      if (typeof data !== 'string') continue;
      const target = path.resolve(repoRoot, assetPath);
      if (!target.startsWith(repoRoot + path.sep)) {
        log.warn(`跳过仓库外图片路径：${assetPath}`);
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(data, 'base64'));
      assets.push(assetPath);
    }
  }
  return { files, assets };
}

function main(): void {
  const elapsedMs = startTimer();
  const repoRoot = path.resolve(__dirname, '..');
  if (!ensureSupportedNodeVersion({ repoRoot, log, command: 'npm run backend:export-yaml' })) {
    process.exitCode = 1;
    return;
  }
  const args = process.argv.slice(2);
  const input = args.find((arg) => !arg.startsWith('--'));
  const outIndex = args.indexOf('--out');
  const outDir = path.resolve(
    repoRoot,
    outIndex !== -1 && args[outIndex + 1] ? args[outIndex + 1] : 'config/user'
  );
  if (!input) {
    log.error('用法：npm run backend:export-yaml -- <导出JSON路径> [--out config/user]');
    process.exitCode = 1;
    return;
  }
  const snapshot = asObject(JSON.parse(fs.readFileSync(path.resolve(input), 'utf8')));
  const result = exportSnapshotToYaml(snapshot, outDir, repoRoot);
  log.ok('已还原 YAML 配置', {
    ms: elapsedMs(),
    files: result.files.length,
    assets: result.assets.length,
  });
  console.log(`  输出目录：${path.relative(repoRoot, outDir)}（${result.files.join('、')}）`);
  console.log('  externalData 为衍生缓存未导出；静态构建会按需重新同步。');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    log.error('导出失败', { message: error instanceof Error ? error.message : String(error) });
    if (isVerbose() && error instanceof Error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  }
}

module.exports = { exportSnapshotToYaml };
