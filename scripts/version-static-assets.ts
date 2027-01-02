import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { createLogger, isVerbose, startTimer } from '../src/lib/logging/logger.ts';
import {
  computeSearchIndexContentVersion,
  type SearchIndexContent,
} from '../src/lib/search-index/index.ts';
import { DEFAULT_SEARCH_INDEX_URL, SEARCH_INDEX_FILE_NAME } from '../src/shared/search-index.ts';

const log = createLogger('version-assets');

const HASH_LENGTH = 10;
const SEARCH_INDEX_REFERENCE = DEFAULT_SEARCH_INDEX_URL;
const SEARCH_INDEX_CONFIG_KEY = 'searchIndexUrl';
const SEARCH_INDEX_CONFIG_REFERENCE = `"${SEARCH_INDEX_CONFIG_KEY}":"${DEFAULT_SEARCH_INDEX_URL}`;
const BUILD_RECORD_FILE = 'build-record.json';
const BUILD_MANIFEST_FILE = 'menav-build.json';
const BUILD_ID_LENGTH = 12;

type StaticAssetVersions = {
  searchIndex: string;
  runtime: string;
  style: string;
  pinyin: string;
};

type VersionedContent = {
  content: string;
  replaced: number;
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getErrorStack(error: unknown): string | undefined {
  return error instanceof Error ? error.stack : undefined;
}

function hashFile(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, HASH_LENGTH);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function versionReference(content: string, reference: string, version: string): VersionedContent {
  // 同时匹配已版本化引用，重复执行时只替换查询串，避免叠加成 ?v=a?v=b
  const pattern = new RegExp(`${escapeRegExp(reference)}(?:\\?v=[0-9a-f]{${HASH_LENGTH}})?`, 'g');
  const matches = content.match(pattern);
  if (!matches) return { content, replaced: 0 };

  return {
    content: content.replace(pattern, `${reference}?v=${version}`),
    replaced: matches.length,
  };
}

function assertFileExists(filePath: string, distDir: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(`缺少待版本化的构建产物：${path.relative(distDir, filePath)}`);
  }
}

function computeSearchIndexVersion(searchIndexPath: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(searchIndexPath, 'utf8'));
  } catch (error) {
    throw new Error(`无法解析搜索索引：${getErrorMessage(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('搜索索引内容无效');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.schemaVersion !== 'number' || !Array.isArray(record.items)) {
    throw new Error('搜索索引缺少 schemaVersion 或 items');
  }
  return computeSearchIndexContentVersion({
    schemaVersion: record.schemaVersion,
    items: record.items as SearchIndexContent['items'],
  });
}

function writeBuildRecord(distDir: string, builtAt = new Date().toISOString()): void {
  fs.writeFileSync(path.join(distDir, BUILD_RECORD_FILE), JSON.stringify({ builtAt }) + '\n');
}

function readGitHead(repoRoot: string): string | null {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 5000,
  });
  const stdout =
    result.status === 0
      ? String(result.stdout || '')
          .trim()
          .toLowerCase()
      : '';
  if (/^[0-9a-f]{40}$/.test(stdout)) return stdout;
  const envSha = String(process.env.GITHUB_SHA || '')
    .trim()
    .toLowerCase();
  return /^[0-9a-f]{40}$/.test(envSha) ? envSha : null;
}

function readPackageVersion(repoRoot: string): string {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

type BuildManifestInput = {
  version: string;
  commit: string | null;
  indexVersion: string;
};

type BuildManifest = BuildManifestInput & {
  schemaVersion: 1;
  buildId: string;
};

function computeBuildId(input: BuildManifestInput): string {
  return createHash('sha256')
    .update(`${input.version}\n${input.commit || 'no-git'}\n${input.indexVersion}`)
    .digest('hex')
    .slice(0, BUILD_ID_LENGTH);
}

// 公开清单只含构建标识与版本信息，供部署核验，不放账号、路径或私有内容
function writeBuildManifest(distDir: string, input: BuildManifestInput): BuildManifest {
  const manifest: BuildManifest = {
    schemaVersion: 1,
    buildId: computeBuildId(input),
    version: input.version,
    commit: input.commit,
    indexVersion: input.indexVersion,
  };
  fs.writeFileSync(path.join(distDir, BUILD_MANIFEST_FILE), `${JSON.stringify(manifest)}\n`);
  return manifest;
}

function versionStaticAssets(distDir: string): StaticAssetVersions {
  const searchIndexPath = path.join(distDir, SEARCH_INDEX_FILE_NAME);
  const runtimePath = path.join(distDir, 'script.js');
  const stylePath = path.join(distDir, 'assets', 'style.css');
  const pinyinPath = path.join(distDir, 'pinyin-match.js');

  [searchIndexPath, runtimePath, stylePath, pinyinPath].forEach((filePath) =>
    assertFileExists(filePath, distDir)
  );

  // 索引版本只由内容字段计算，构建时间变化不触发缓存失效
  const searchIndex = computeSearchIndexVersion(searchIndexPath);
  const runtime = hashFile(runtimePath);
  const style = hashFile(stylePath);
  const pinyin = hashFile(pinyinPath);

  const htmlFiles = fs
    .readdirSync(distDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.html'))
    .map((entry) => path.join(distDir, entry.name));
  if (htmlFiles.length === 0) throw new Error('dist 中未找到可版本化的 HTML 文件');

  const htmlAssetVersions: Array<[string, string]> = [
    ['./assets/style.css', style],
    ['./pinyin-match.js', pinyin],
    ['./script.js', runtime],
  ];

  let replacedReferences = 0;
  let searchIndexReplacements = 0;
  htmlFiles.forEach((htmlPath) => {
    let html = fs.readFileSync(htmlPath, 'utf8');
    let fileReplacements = 0;

    htmlAssetVersions.forEach(([reference, version]) => {
      const result = versionReference(html, reference, version);
      html = result.content;
      fileReplacements += result.replaced;
    });

    // 只替换页面配置中的索引键，避免误改用户内容里的同名相对路径
    const indexResult = versionReference(html, SEARCH_INDEX_CONFIG_REFERENCE, searchIndex);
    html = indexResult.content;
    fileReplacements += indexResult.replaced;
    searchIndexReplacements += indexResult.replaced;

    if (fileReplacements === 0) return;
    fs.writeFileSync(htmlPath, html);
    replacedReferences += fileReplacements;
  });

  if (searchIndexReplacements === 0) {
    throw new Error(`dist HTML 中未找到页面配置搜索索引引用 ${SEARCH_INDEX_REFERENCE}，无法版本化`);
  }
  if (replacedReferences === 0) {
    throw new Error('dist HTML 中未找到需要版本化的静态资源引用');
  }

  return { searchIndex, runtime, style, pinyin };
}

function main() {
  const elapsedMs = startTimer();
  const repoRoot = path.resolve(__dirname, '..');
  const distDir = path.join(repoRoot, 'dist');
  const versions = versionStaticAssets(distDir);
  // 最新构建时间写入独立记录，不随缓存的搜索索引复用
  writeBuildRecord(distDir);
  writeBuildManifest(distDir, {
    version: readPackageVersion(repoRoot),
    commit: readGitHead(repoRoot),
    indexVersion: versions.searchIndex,
  });

  log.ok('完成', { ms: elapsedMs(), ...versions });
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    log.error('失败', { message: getErrorMessage(error) });
    const stack = getErrorStack(error);
    if (isVerbose() && stack) console.error(stack);
    process.exitCode = 1;
  }
}

module.exports = {
  BUILD_MANIFEST_FILE,
  BUILD_RECORD_FILE,
  computeBuildId,
  hashFile,
  readGitHead,
  readPackageVersion,
  versionStaticAssets,
  writeBuildManifest,
  writeBuildRecord,
};
