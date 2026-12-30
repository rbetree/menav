const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const yaml = require('js-yaml');

const {
  buildSourceStatus,
  collectFailedSources,
  collectStaleSources,
  decideSourceCacheWrite,
  formatSourceNoticeList,
  mergeSourceStatuses,
  normalizeSourceStatuses,
  sanitizeDiagnosticError,
  sanitizeDiagnosticUrl,
} = require('../src/lib/cache/source-status.ts');
const { tryLoadArticlesFeedCache } = require('../src/lib/cache/articles.ts');
const {
  tryLoadProjectsHeatmapCache,
  tryLoadProjectsRepoCache,
} = require('../src/lib/cache/projects.ts');
const { normalizeUrlKey } = require('../src/lib/site-data/sites.ts');
const { collectSiteExternalData } = require('../src/lib/site-model/external-data.ts');

const REPO_ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(REPO_ROOT, 'test', 'fixtures', 'sync-fallback.cjs');
const REGISTER = path.join(REPO_ROOT, 'scripts', 'register-ts.cjs');

function writeConfig(dir: string, options: Record<string, any> = {}) {
  const cacheDir = options.cacheDir;
  const articleSites = options.articleSites || [
    { name: '甲站', icon: 'fas fa-pen', url: 'https://a.example/' },
    { name: '乙站', icon: 'fas fa-pen', url: 'https://b.example/' },
  ];
  const repoSites = options.repoSites || [
    { name: '甲仓库', icon: 'fab fa-github', url: 'https://github.com/a/one' },
    { name: '乙仓库', icon: 'fab fa-github', url: 'https://github.com/b/two' },
  ];
  const username = options.username === undefined ? 'tester' : options.username;
  fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'site.yml'),
    yaml.dump({
      title: '测试站点',
      description: 'T14 同步回退测试',
      author: 'tester',
      favicon: 'menav.svg',
      logo_text: 'Test',
      fonts: { source: 'system' },
      rss: {
        enabled: true,
        cacheDir,
        fetch: { timeoutMs: 1000, totalTimeoutMs: 5000, maxRetries: 0, maxRedirects: 2 },
      },
      github: { username, cacheDir },
      navigation: [
        { name: '文章', icon: 'fas fa-book', id: 'articles' },
        { name: '项目', icon: 'fas fa-project-diagram', id: 'projects' },
      ],
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'pages', 'articles.yml'),
    yaml.dump({
      title: '文章',
      subtitle: '文章聚合',
      template: 'articles',
      categories: [{ name: '来源', icon: 'fas fa-rss', sites: articleSites }],
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'pages', 'projects.yml'),
    yaml.dump({
      title: '项目',
      subtitle: '项目展示',
      template: 'projects',
      categories: [{ name: '仓库', icon: 'fas fa-code', sites: repoSites }],
    }),
    'utf8'
  );
}

function runSync(
  scripts: string[],
  env: Record<string, string | undefined>
): Promise<Array<{ script: string; code: number; stdout: string; stderr: string }>> {
  return Promise.all(
    scripts.map(
      (script) =>
        new Promise<{ script: string; code: number; stdout: string; stderr: string }>(
          (resolve, reject) => {
            const child = spawn(
              process.execPath,
              ['-r', FIXTURE, '-r', REGISTER, path.join(REPO_ROOT, 'scripts', script)],
              { cwd: REPO_ROOT, env, stdio: 'pipe' }
            );
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (chunk: Buffer) => {
              stdout += chunk.toString();
            });
            child.stderr.on('data', (chunk: Buffer) => {
              stderr += chunk.toString();
            });
            child.on('error', reject);
            child.on('exit', (code: number | null) => {
              resolve({ script, code: code === null ? 1 : code, stdout, stderr });
            });
          }
        )
    )
  );
}

function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readReport(file: string) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function findSource(report: any[], script: string, url: string) {
  const entry = report.find((item) => item.script === script);
  assert.ok(entry, `报告缺少 ${script}`);
  const source = entry.sources.find((item: any) => String(item.url || '').includes(url));
  assert.ok(source, `报告缺少来源 ${url}`);
  return source;
}

function loadModel(configDir: string, cacheDir: string) {
  process.env.MENAV_CONFIG_DIR = configDir;
  process.env.MENAV_SNAPSHOT_FILE = '';
  process.env.RSS_CACHE_DIR = cacheDir;
  process.env.PROJECTS_CACHE_DIR = cacheDir;
  process.env.MENAV_CONFIG_DIAGNOSTICS = 'silent';
  const { loadConfig } = require('../src/lib/config/index.ts');
  const { buildSiteModel } = require('../src/lib/site-model/index.ts');
  const { collectSiteExternalData } = require('../src/lib/site-model/external-data.ts');
  const config = loadConfig();
  const model = buildSiteModel({ config, externalData: collectSiteExternalData(config) });
  const page = (id: string) => model.pages.find((item: any) => item.id === id)?.data;
  return { config, model, page };
}

function baseEnv(
  configDir: string,
  cacheDir: string,
  reportPath: string,
  extra: Record<string, string> = {}
) {
  return {
    ...process.env,
    MENAV_CONFIG_DIR: configDir,
    MENAV_SNAPSHOT_FILE: '',
    MENAV_SYNC_REPORT: reportPath,
    RSS_CACHE_DIR: cacheDir,
    PROJECTS_CACHE_DIR: cacheDir,
    MENAV_CONFIG_DIAGNOSTICS: 'silent',
    RSS_ENABLED: 'true',
    PROJECTS_ENABLED: 'true',
    HEATMAP_ENABLED: 'true',
    ...extra,
  };
}

test('来源状态：记录最近成功、最近尝试与本次结果，失败保留上次成功时间', () => {
  const previous = {
    name: '甲站',
    url: 'https://a.example/',
    lastSuccessAt: '2026-12-30T00:00:00.000Z',
    lastAttemptAt: '2026-12-30T00:00:00.000Z',
    result: 'success' as const,
  };
  const failed = buildSourceStatus({
    name: '甲站',
    url: 'https://a.example/',
    previous,
    result: 'failed',
    attemptedAt: '2026-12-31T00:00:00.000Z',
  });
  assert.deepEqual(failed, {
    name: '甲站',
    url: 'https://a.example/',
    lastSuccessAt: '2026-12-30T00:00:00.000Z',
    lastAttemptAt: '2026-12-31T00:00:00.000Z',
    result: 'failed',
  });

  const recovered = buildSourceStatus({
    name: '甲站',
    url: 'https://a.example/',
    previous: failed,
    result: 'success',
    attemptedAt: '2026-12-31T01:00:00.000Z',
  });
  assert.equal(recovered.lastSuccessAt, '2026-12-31T01:00:00.000Z');
  assert.equal(recovered.result, 'success');
});

test('来源状态：旧缓存可由 sites/repos 派生，并区分过期与无缓存失败', () => {
  const derived = normalizeSourceStatuses(
    [
      { name: '甲站', url: 'https://a.example/', status: 'success' },
      { name: '乙站', url: 'https://b.example/', status: 'failed' },
    ],
    '2026-12-30T00:00:00.000Z'
  );
  assert.equal(derived[0].lastSuccessAt, '2026-12-30T00:00:00.000Z');
  assert.equal(derived[1].lastSuccessAt, null);

  const states = [
    {
      name: '甲站',
      url: 'https://a.example/',
      lastSuccessAt: '2026-12-30T00:00:00.000Z',
      lastAttemptAt: '2026-12-31T00:00:00.000Z',
      result: 'failed' as const,
    },
    {
      name: '乙站',
      url: 'https://b.example/',
      lastSuccessAt: null,
      lastAttemptAt: '2026-12-31T00:00:00.000Z',
      result: 'failed' as const,
    },
  ];
  assert.deepEqual(
    collectStaleSources(states).map((item: any) => item.name),
    ['甲站']
  );
  assert.deepEqual(
    collectFailedSources(states).map((item: any) => item.name),
    ['乙站']
  );
  assert.equal(formatSourceNoticeList(collectStaleSources(states)), '甲站（2026-12-30）');
});

test('来源状态：写入策略区分更新、仅记录状态与跳过', () => {
  assert.equal(decideSourceCacheWrite(0, 0, false), 'update');
  assert.equal(decideSourceCacheWrite(2, 1, false), 'update');
  assert.equal(decideSourceCacheWrite(2, 0, true), 'status-only');
  assert.equal(decideSourceCacheWrite(2, 0, false), 'skip');
});

test('来源状态：D1 基线时间回填到失败的新缓存状态', () => {
  const merged = mergeSourceStatuses(
    [
      {
        name: '乙站',
        url: 'https://b.example/',
        lastSuccessAt: null,
        lastAttemptAt: '2026-12-31T00:00:00.000Z',
        result: 'failed' as const,
      },
    ],
    [
      {
        name: '乙站',
        url: 'https://b.example/',
        lastSuccessAt: '2026-12-29T00:00:00.000Z',
        lastAttemptAt: '2026-12-29T00:00:00.000Z',
        result: 'success' as const,
      },
    ]
  );
  assert.equal(merged[0].lastSuccessAt, '2026-12-29T00:00:00.000Z');
  assert.equal(merged[0].result, 'failed');
});

test('诊断脱敏：URL 去凭据、查询与片段，错误信息脱敏令牌', () => {
  assert.equal(
    sanitizeDiagnosticUrl('https://user:pass@example.com/feed?token=abc#frag'),
    'https://example.com/feed'
  );
  const text = sanitizeDiagnosticError(
    '请求 https://example.com/feed?token=abc 失败 Authorization: Bearer secret-token'
  );
  assert.ok(!text.includes('abc'));
  assert.ok(!text.includes('secret-token'));
  assert.match(text, /https:\/\/example\.com\/feed/);
});

test('缓存读取：按当前来源过滤并给出过期/不可用来源', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-source-cache-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'articles.feed-cache.json'),
      JSON.stringify({
        pageId: 'articles',
        generatedAt: '2026-12-30T00:00:00.000Z',
        articles: [
          {
            title: '甲文',
            url: 'https://a.example/1',
            sourceUrl: 'https://a.example/',
          },
          {
            title: '已删来源',
            url: 'https://gone.example/1',
            sourceUrl: 'https://gone.example/',
          },
        ],
        sources: [
          {
            name: '甲站',
            url: 'https://a.example/',
            lastSuccessAt: '2026-12-30T00:00:00.000Z',
            lastAttemptAt: '2026-12-31T00:00:00.000Z',
            result: 'failed',
          },
          {
            name: '已删来源',
            url: 'https://gone.example/',
            lastSuccessAt: '2026-12-30T00:00:00.000Z',
            lastAttemptAt: '2026-12-31T00:00:00.000Z',
            result: 'failed',
          },
        ],
      }),
      'utf8'
    );
    const allowed = new Set([normalizeUrlKey('https://a.example/')]);
    const cache = tryLoadArticlesFeedCache('articles', { snapshot: { cacheDir: dir } }, allowed);
    assert.ok(cache);
    assert.deepEqual(
      cache.items.map((item: any) => item.name),
      ['甲文']
    );
    assert.deepEqual(
      cache.meta.staleSources.map((item: any) => item.name),
      ['甲站']
    );
    assert.deepEqual(cache.meta.successfulSourceUrls, []);

    fs.writeFileSync(
      path.join(dir, 'projects.heatmap-cache.json'),
      JSON.stringify({
        pageId: 'projects',
        username: 'tester',
        generatedAt: '2026-12-30T00:00:00.000Z',
        sourceUrl: 'https://github.com/users/tester/contributions',
        html: '<div class="heatmap">42 contributions</div>',
        sources: [
          {
            name: 'github-contributions',
            url: 'https://github.com/users/tester/contributions',
            lastSuccessAt: '2026-12-30T00:00:00.000Z',
            lastAttemptAt: '2026-12-31T00:00:00.000Z',
            result: 'failed',
          },
        ],
      }),
      'utf8'
    );
    const matched = tryLoadProjectsHeatmapCache(
      'projects',
      { snapshot: { cacheDir: dir } },
      'tester'
    );
    assert.ok(matched);
    assert.equal(matched.meta.staleSources.length, 1);
    assert.equal(
      tryLoadProjectsHeatmapCache('projects', { snapshot: { cacheDir: dir } }, 'other'),
      null
    );

    fs.writeFileSync(
      path.join(dir, 'projects.repo-cache.json'),
      JSON.stringify({
        pageId: 'projects',
        generatedAt: '2026-12-30T00:00:00.000Z',
        repos: [{ url: 'https://github.com/a/one', stars: 42 }],
        sources: [
          {
            name: 'a/one',
            url: 'https://github.com/a/one',
            lastSuccessAt: '2026-12-30T00:00:00.000Z',
            lastAttemptAt: '2026-12-31T00:00:00.000Z',
            result: 'failed',
          },
        ],
      }),
      'utf8'
    );
    const repoCache = tryLoadProjectsRepoCache('projects', { snapshot: { cacheDir: dir } });
    assert.ok(repoCache);
    assert.equal(repoCache.meta.staleSources[0].name, 'a/one');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同步回退集成：部分失败保留旧数据与时间，恢复后替换，首次无缓存不写文件', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-sync-fallback-'));
  const configDir = path.join(root, 'config');
  const cacheDir = path.join(root, 'cache');
  const reportPath = path.join(root, 'report.jsonl');
  fs.mkdirSync(cacheDir, { recursive: true });
  writeConfig(configDir, { cacheDir: cacheDir.replace(/\\/g, '/') });

  try {
    // 1. 首次全部成功，写入基线缓存
    const seed = await runSync(
      ['sync-articles.ts', 'sync-projects.ts', 'sync-heatmap.ts'],
      baseEnv(configDir, cacheDir, reportPath)
    );
    seed.forEach((item) => assert.equal(item.code, 0, item.stderr));
    const feedCachePath = path.join(cacheDir, 'articles.feed-cache.json');
    const repoCachePath = path.join(cacheDir, 'projects.repo-cache.json');
    const heatmapCachePath = path.join(cacheDir, 'projects.heatmap-cache.json');
    assert.ok(fs.existsSync(feedCachePath));
    assert.ok(fs.existsSync(repoCachePath));
    assert.ok(fs.existsSync(heatmapCachePath));

    const seedFeed = readJson(feedCachePath);
    assert.deepEqual(
      seedFeed.sources.map((source: any) => [source.url, source.result]),
      [
        ['https://a.example/', 'success'],
        ['https://b.example/', 'success'],
      ]
    );
    assert.deepEqual(seedFeed.articles.map((article: any) => article.title).sort(), [
      '乙站文章',
      '新甲文章',
    ]);
    assert.ok(!fs.readFileSync(feedCachePath, 'utf8').includes('secret-token'));
    assert.equal(seedFeed.sites[0].feedUrl, 'https://a.example/feed');
    const seedFeedB = seedFeed.sources.find((source: any) => source.url.includes('b.example'));
    const seedRepo = readJson(repoCachePath);
    const seedRepoB = seedRepo.sources.find((source: any) => source.url.includes('b/two'));
    const seedHeatmap = readJson(heatmapCachePath);
    assert.match(seedHeatmap.html, /42 contributions/);
    assert.equal(seedHeatmap.sources[0].result, 'success');
    const seedHeatmapGeneratedAt = seedHeatmap.generatedAt;
    const seedHeatmapLastSuccess = seedHeatmap.sources[0].lastSuccessAt;

    // 2. 部分失败：乙站、乙仓库与热力图失败，保留上次成功内容与时间
    fs.rmSync(reportPath, { force: true });
    const partial = await runSync(
      ['sync-articles.ts', 'sync-projects.ts', 'sync-heatmap.ts'],
      baseEnv(configDir, cacheDir, reportPath, {
        MENAV_TEST_FAIL_TARGETS: 'b.example,api.github.com/repos/b/two,github.com',
      })
    );
    partial.forEach((item) => assert.equal(item.code, 0, item.stderr));
    const partialReport = readReport(reportPath);
    const partialFeedReport = findSource(partialReport, 'articles', 'b.example');
    assert.equal(partialFeedReport.result, 'failed');
    assert.equal(partialFeedReport.lastSuccessAt, seedFeedB.lastSuccessAt);
    assert.equal(partialFeedReport.fallback, true);
    assert.match(partialFeedReport.error, /503/);
    assert.ok(!JSON.stringify(partialReport).includes('secret-token'));

    const partialFeed = readJson(feedCachePath);
    const partialFeedB = partialFeed.sources.find((source: any) =>
      source.url.includes('b.example')
    );
    assert.equal(partialFeedB.result, 'failed');
    assert.equal(partialFeedB.lastSuccessAt, seedFeedB.lastSuccessAt);
    assert.ok(Date.parse(partialFeedB.lastAttemptAt) >= Date.parse(seedFeedB.lastAttemptAt));
    assert.deepEqual(partialFeed.articles.map((article: any) => article.title).sort(), [
      '乙站文章',
      '新甲文章',
    ]);
    assert.equal(
      partialFeed.sites.find((site: any) => site.url.includes('b.example')).error,
      undefined
    );
    const partialFeedA = partialFeed.sources.find((source: any) =>
      source.url.includes('a.example')
    );
    assert.equal(partialFeedA.result, 'success');

    const partialRepo = readJson(repoCachePath);
    const partialRepoB = partialRepo.sources.find((source: any) => source.url.includes('b/two'));
    assert.equal(partialRepoB.result, 'failed');
    assert.equal(partialRepoB.lastSuccessAt, seedRepoB.lastSuccessAt);
    assert.equal(partialRepo.repos.find((repo: any) => repo.url.includes('b/two')).stars, 7);
    const partialRepoReport = findSource(partialReport, 'projects', 'b/two');
    assert.equal(partialRepoReport.result, 'failed');
    assert.equal(partialRepoReport.fallback, true);

    const partialHeatmap = readJson(heatmapCachePath);
    assert.equal(partialHeatmap.html, seedHeatmap.html);
    assert.equal(partialHeatmap.generatedAt, seedHeatmapGeneratedAt);
    assert.equal(partialHeatmap.sources[0].result, 'failed');
    assert.equal(partialHeatmap.sources[0].lastSuccessAt, seedHeatmapLastSuccess);
    const partialHeatmapReport = findSource(partialReport, 'heatmap', 'github.com');
    assert.equal(partialHeatmapReport.result, 'failed');
    assert.equal(partialHeatmapReport.lastSuccessAt, seedHeatmapLastSuccess);
    assert.equal(partialHeatmapReport.fallback, true);

    // 页面模型：过期提示来源只包含当前配置来源
    const partialModel = loadModel(configDir, cacheDir);
    const partialArticles = partialModel.page('articles');
    assert.deepEqual(
      partialArticles.articlesMeta.staleSources.map((item: any) => item.name),
      ['乙站']
    );
    assert.deepEqual(partialArticles.articlesMeta.failedSources, []);
    const partialProjects = partialModel.page('projects');
    assert.equal(partialProjects.projectsMeta.heatmap.staleSources.length, 1);
    assert.deepEqual(
      partialProjects.projectsMeta.repoStaleSources.map((item: any) => item.name),
      ['b/two']
    );

    // 3. 恢复：成功来源替换旧状态并清除过期提示
    fs.rmSync(reportPath, { force: true });
    const recovered = await runSync(
      ['sync-articles.ts', 'sync-projects.ts', 'sync-heatmap.ts'],
      baseEnv(configDir, cacheDir, reportPath)
    );
    recovered.forEach((item) => assert.equal(item.code, 0, item.stderr));
    const recoveredFeed = readJson(feedCachePath);
    const recoveredFeedB = recoveredFeed.sources.find((source: any) =>
      source.url.includes('b.example')
    );
    assert.equal(recoveredFeedB.result, 'success');
    assert.ok(Date.parse(recoveredFeedB.lastSuccessAt) > Date.parse(seedFeedB.lastSuccessAt));
    const recoveredRepo = readJson(repoCachePath);
    assert.equal(
      recoveredRepo.sources.find((source: any) => source.url.includes('b/two')).result,
      'success'
    );
    const recoveredHeatmap = readJson(heatmapCachePath);
    assert.equal(recoveredHeatmap.sources[0].result, 'success');
    assert.ok(Date.parse(recoveredHeatmap.generatedAt) >= Date.parse(seedHeatmapGeneratedAt));
    const recoveredModel = loadModel(configDir, cacheDir);
    assert.deepEqual(recoveredModel.page('articles').articlesMeta.staleSources, []);
    assert.equal(recoveredModel.page('projects').projectsMeta.heatmap.staleSources.length, 0);
    assert.deepEqual(recoveredModel.page('projects').projectsMeta.repoStaleSources, []);

    // 4. 来源明确返回空列表：更新为空结果，不视为失败
    fs.rmSync(reportPath, { force: true });
    const emptyRun = await runSync(
      ['sync-articles.ts'],
      baseEnv(configDir, cacheDir, reportPath, { MENAV_TEST_EMPTY_FEEDS: 'a.example' })
    );
    emptyRun.forEach((item) => assert.equal(item.code, 0, item.stderr));
    const emptyFeed = readJson(feedCachePath);
    const emptySourceA = emptyFeed.sources.find((source: any) => source.url.includes('a.example'));
    assert.equal(emptySourceA.result, 'success');
    assert.equal(
      emptyFeed.articles.some((article: any) => article.sourceUrl.includes('a.example')),
      false
    );
    assert.equal(
      emptyFeed.articles.some((article: any) => article.sourceUrl.includes('b.example')),
      true
    );
    const emptyModel = loadModel(configDir, cacheDir);
    assert.deepEqual(emptyModel.page('articles').articlesMeta.staleSources, []);
    assert.deepEqual(emptyModel.page('articles').articlesMeta.failedSources, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('同步回退集成：首次失败无缓存不写文件，页面显示空状态并可继续构建', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-sync-first-fail-'));
  const configDir = path.join(root, 'config');
  const cacheDir = path.join(root, 'cache');
  const reportPath = path.join(root, 'report.jsonl');
  fs.mkdirSync(cacheDir, { recursive: true });
  writeConfig(configDir, { cacheDir: cacheDir.replace(/\\/g, '/') });
  try {
    const failed = await runSync(
      ['sync-articles.ts', 'sync-projects.ts', 'sync-heatmap.ts'],
      baseEnv(configDir, cacheDir, reportPath, {
        MENAV_TEST_FAIL_TARGETS: 'a.example,b.example,api.github.com,github.com',
      })
    );
    failed.forEach((item) => assert.equal(item.code, 0, item.stderr));
    assert.equal(fs.existsSync(path.join(cacheDir, 'articles.feed-cache.json')), false);
    assert.equal(fs.existsSync(path.join(cacheDir, 'projects.repo-cache.json')), false);
    assert.equal(fs.existsSync(path.join(cacheDir, 'projects.heatmap-cache.json')), false);
    const report = readReport(reportPath);
    const sources = report.flatMap((entry) => entry.sources);
    assert.ok(sources.length >= 3);
    for (const source of sources) {
      assert.equal(source.result, 'failed');
      assert.equal(source.lastSuccessAt, null);
      assert.notEqual(source.fallback, true);
    }
    const model = loadModel(configDir, cacheDir);
    assert.deepEqual(model.page('articles').articlesItems, []);
    assert.equal(model.page('articles').articlesMeta, null);
    assert.equal(model.page('projects').projectsMeta.heatmap.html, undefined);
    assert.equal(model.page('projects').projectsMeta.repoMetaMissing, true);
    assert.deepEqual(
      model.model.navigationData.map((item: any) => item.id),
      ['articles', 'projects']
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('同步回退集成：移除的来源不从缓存复活，用户名变更不复用旧热力图', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-sync-removed-'));
  const configDir = path.join(root, 'config');
  const cacheDir = path.join(root, 'cache');
  const reportPath = path.join(root, 'report.jsonl');
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheDirText = cacheDir.replace(/\\/g, '/');
  writeConfig(configDir, { cacheDir: cacheDirText });
  try {
    const seed = await runSync(
      ['sync-articles.ts', 'sync-projects.ts', 'sync-heatmap.ts'],
      baseEnv(configDir, cacheDir, reportPath)
    );
    seed.forEach((item) => assert.equal(item.code, 0, item.stderr));

    writeConfig(configDir, {
      cacheDir: cacheDirText,
      articleSites: [{ name: '甲站', icon: 'fas fa-pen', url: 'https://a.example/' }],
      repoSites: [{ name: '甲仓库', icon: 'fab fa-github', url: 'https://github.com/a/one' }],
      username: 'other',
    });
    fs.rmSync(reportPath, { force: true });
    const removed = await runSync(
      ['sync-articles.ts', 'sync-projects.ts', 'sync-heatmap.ts'],
      baseEnv(configDir, cacheDir, reportPath, {
        MENAV_TEST_FAIL_TARGETS: 'a.example,api.github.com,github.com',
      })
    );
    removed.forEach((item) => assert.equal(item.code, 0, item.stderr));

    const feedCache = readJson(path.join(cacheDir, 'articles.feed-cache.json'));
    assert.deepEqual(
      feedCache.sources.map((source: any) => source.url),
      ['https://a.example/']
    );
    assert.equal(
      feedCache.articles.some((article: any) => article.sourceUrl.includes('b.example')),
      false
    );
    const repoCache = readJson(path.join(cacheDir, 'projects.repo-cache.json'));
    assert.deepEqual(
      repoCache.sources.map((source: any) => source.url),
      ['https://github.com/a/one']
    );
    assert.equal(
      repoCache.repos.some((repo: any) => repo.url.includes('b/two')),
      false
    );
    const heatmapCache = readJson(path.join(cacheDir, 'projects.heatmap-cache.json'));
    assert.equal(heatmapCache.username, 'tester');
    assert.equal(heatmapCache.sources[0].result, 'success');
    const heatmapReport = findSource(readReport(reportPath), 'heatmap', 'github.com');
    assert.equal(heatmapReport.fallback, undefined);
    assert.equal(heatmapReport.lastSuccessAt, null);

    const model = loadModel(configDir, cacheDir);
    assert.deepEqual(
      model.page('articles').articlesMeta.staleSources.map((item: any) => item.name),
      ['甲站']
    );
    assert.equal(model.page('projects').projectsMeta.heatmap.html, undefined);
    assert.equal(model.page('projects').projectsMeta.heatmap.staleSources.length, 0);
    assert.deepEqual(
      model.page('projects').projectsMeta.repoStaleSources.map((item: any) => item.name),
      ['a/one']
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
