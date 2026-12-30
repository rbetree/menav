const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  BUILD_MANIFEST_FILE,
  BUILD_RECORD_FILE,
  computeBuildId,
  versionStaticAssets,
  writeBuildManifest,
  writeBuildRecord,
} = require('../scripts/version-static-assets.ts');
const { computeSearchIndexContentVersion } = require('../src/lib/search-index/index.ts');

const repoRoot = path.resolve(__dirname, '..');
const HASH_LENGTH = 10;
const STYLE_CONTENT = 'body{color:#000}';
const PINYIN_CONTENT = 'window.PinyinMatch={};';
const RUNTIME_SOURCE = 'const DEFAULT="./search-index.json";fetch(DEFAULT);';

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, HASH_LENGTH);
}

function makeSearchIndexContent(title = '示例站点') {
  return {
    schemaVersion: 1,
    items: [
      {
        pageId: 'common',
        title,
        description: '示例描述',
        url: 'https://example.com/',
        icon: 'fas fa-link',
        type: 'site',
        searchText: `${title} 示例描述`.toLowerCase(),
      },
    ],
  };
}

function makeRuntimeConfigHtml(searchIndexUrl = './search-index.json') {
  return `<script id="menav-runtime-config" type="application/json">${JSON.stringify({
    version: '1.0.0',
    timestamp: '2026-01-01T00:00:00.000Z',
    searchIndexUrl,
  })}</script>`;
}

function createDistFixture(options = {}) {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-version-assets-'));
  const searchIndexContent = JSON.stringify(options.searchIndex ?? makeSearchIndexContent());
  const runtimeSource = options.runtimeSource ?? RUNTIME_SOURCE;
  const htmlSource =
    options.htmlSource ??
    [
      '<link rel="stylesheet" href="./assets/style.css">',
      '<script src="./pinyin-match.js" defer></script>',
      '<script src="./script.js" defer></script>',
      makeRuntimeConfigHtml(),
    ].join('');

  fs.mkdirSync(path.join(distDir, 'assets'));
  fs.writeFileSync(path.join(distDir, 'search-index.json'), searchIndexContent);
  fs.writeFileSync(path.join(distDir, 'script.js'), runtimeSource);
  fs.writeFileSync(path.join(distDir, 'pinyin-match.js'), PINYIN_CONTENT);
  fs.writeFileSync(path.join(distDir, 'assets', 'style.css'), STYLE_CONTENT);
  fs.writeFileSync(path.join(distDir, 'index.html'), htmlSource);

  return { distDir, searchIndexContent, runtimeSource };
}

test('静态资源版本化：索引内容 hash 注入页面配置，脚本保持原样', () => {
  const searchIndex = makeSearchIndexContent();
  const { distDir, runtimeSource } = createDistFixture({ searchIndex });
  try {
    const versions = versionStaticAssets(distDir);
    const runtimeAfter = fs.readFileSync(path.join(distDir, 'script.js'), 'utf8');
    const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');

    assert.equal(versions.searchIndex, computeSearchIndexContentVersion(searchIndex));
    assert.equal(runtimeAfter, runtimeSource, '脚本不应再被索引版本改写');
    assert.equal(versions.runtime, sha256(runtimeSource));
    assert.equal(versions.style, sha256(STYLE_CONTENT));
    assert.equal(versions.pinyin, sha256(PINYIN_CONTENT));
    assert.ok(html.includes(`"searchIndexUrl":"./search-index.json?v=${versions.searchIndex}"`));
    assert.ok(html.includes(`./assets/style.css?v=${versions.style}`));
    assert.ok(html.includes(`./pinyin-match.js?v=${versions.pinyin}`));
    assert.ok(html.includes(`./script.js?v=${versions.runtime}`));
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
});

test('静态资源版本化：重复执行只替换查询串', () => {
  const { distDir } = createDistFixture();
  try {
    const first = versionStaticAssets(distDir);
    const second = versionStaticAssets(distDir);
    const runtimeAfter = fs.readFileSync(path.join(distDir, 'script.js'), 'utf8');
    const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');

    assert.deepEqual(second, first);
    assert.equal((runtimeAfter.match(/\?v=/g) || []).length, 0);
    assert.equal((html.match(/\?v=/g) || []).length, 4);
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
});

test('静态资源版本化：同内容不同构建时间版本稳定', () => {
  const { distDir } = createDistFixture();
  try {
    const first = versionStaticAssets(distDir);
    const rebuilt = {
      ...makeSearchIndexContent(),
      generatedAt: '2026-12-31T12:00:00.000Z',
    };
    fs.writeFileSync(path.join(distDir, 'search-index.json'), JSON.stringify(rebuilt));
    const second = versionStaticAssets(distDir);

    assert.deepEqual(second, first);
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
});

test('静态资源版本化：改名后刷新索引版本且脚本可复用', () => {
  const { distDir } = createDistFixture();
  try {
    const first = versionStaticAssets(distDir);
    fs.writeFileSync(
      path.join(distDir, 'search-index.json'),
      JSON.stringify(makeSearchIndexContent('更名站点'))
    );
    const second = versionStaticAssets(distDir);
    const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');

    assert.notEqual(second.searchIndex, first.searchIndex);
    assert.equal(second.runtime, first.runtime, '仅内容变化时脚本版本应保持不变');
    assert.ok(html.includes(`"searchIndexUrl":"./search-index.json?v=${second.searchIndex}"`));
    assert.ok(html.includes(`./script.js?v=${first.runtime}`));
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
});

test('静态资源版本化：缺失页面配置索引引用时失败', () => {
  const { distDir } = createDistFixture({
    htmlSource: [
      '<link rel="stylesheet" href="./assets/style.css">',
      '<script src="./pinyin-match.js" defer></script>',
      '<script src="./script.js" defer></script>',
    ].join(''),
  });
  try {
    assert.throws(() => versionStaticAssets(distDir), /search-index\.json/);
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
});

test('静态资源版本化：索引 JSON 无法解析或缺少字段时失败', () => {
  const { distDir } = createDistFixture();
  try {
    fs.writeFileSync(path.join(distDir, 'search-index.json'), 'not-json');
    assert.throws(() => versionStaticAssets(distDir), /无法解析搜索索引/);
    fs.writeFileSync(path.join(distDir, 'search-index.json'), JSON.stringify({ items: [] }));
    assert.throws(() => versionStaticAssets(distDir), /schemaVersion/);
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
});

test('静态资源版本化：构建流水线与最终审计均接入版本化', () => {
  const buildPipeline = fs.readFileSync(
    path.join(repoRoot, 'scripts', 'lib', 'build-pipeline.ts'),
    'utf8'
  );
  const auditFinal = fs.readFileSync(path.join(repoRoot, 'scripts', 'audit-final.ts'), 'utf8');

  assert.ok(buildPipeline.includes("'version-static-assets.ts'"));
  assert.ok(
    buildPipeline.indexOf('run-astro-build.ts') < buildPipeline.indexOf('version-static-assets.ts'),
    '版本化必须在 Astro build 之后执行'
  );
  assert.ok(auditFinal.includes('auditStaticAssetVersioning'));
  assert.ok(auditFinal.includes('auditBuildRecord'));
  assert.ok(auditFinal.includes('auditBuildManifest'));
  assert.ok(auditFinal.includes("'./script.js?v='"));
  assert.ok(auditFinal.includes('"searchIndexUrl":"./search-index.json?v='));
});

test('静态资源版本化：缺少构建产物时失败', () => {
  const { distDir } = createDistFixture();
  try {
    fs.rmSync(path.join(distDir, 'assets', 'style.css'));
    assert.throws(() => versionStaticAssets(distDir), /assets[\\/]style\.css/);
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
});

test('静态资源版本化：版本清单只含构建标识与版本信息', () => {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-build-manifest-'));
  try {
    const input = {
      version: '2.0.0',
      commit: 'a'.repeat(40),
      indexVersion: '0123456789',
    };
    const manifest = writeBuildManifest(distDir, input);
    const written = JSON.parse(fs.readFileSync(path.join(distDir, BUILD_MANIFEST_FILE), 'utf8'));
    assert.deepEqual(written, manifest);
    assert.deepEqual(Object.keys(written).sort(), [
      'buildId',
      'commit',
      'indexVersion',
      'schemaVersion',
      'version',
    ]);
    assert.equal(written.schemaVersion, 1);
    assert.equal(written.buildId, computeBuildId(input));
    assert.match(written.buildId, /^[0-9a-f]{12}$/);
    assert.equal(written.commit, input.commit);

    const noGit = writeBuildManifest(distDir, { ...input, commit: null });
    assert.equal(noGit.commit, null);
    assert.notEqual(noGit.buildId, manifest.buildId);
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
});

test('静态资源版本化：构建记录写入独立的构建时间', () => {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-build-record-'));
  try {
    writeBuildRecord(distDir, '2026-12-31T00:00:00.000Z');
    const record = JSON.parse(fs.readFileSync(path.join(distDir, BUILD_RECORD_FILE), 'utf8'));
    assert.equal(record.builtAt, '2026-12-31T00:00:00.000Z');

    writeBuildRecord(distDir);
    const generated = JSON.parse(fs.readFileSync(path.join(distDir, BUILD_RECORD_FILE), 'utf8'));
    assert.match(generated.builtAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(Number.isNaN(Date.parse(generated.builtAt)), false);
  } finally {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
});
