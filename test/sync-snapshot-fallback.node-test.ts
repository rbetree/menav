const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { collectSiteExternalData } = require('../src/lib/site-model/external-data.ts');

test('快照刷新：按快照配置回退 D1 基线，移除来源不复活，失败来源沿用基线成功时间', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-snapshot-fallback-'));
  const freshDir = path.join(dir, 'fresh');
  fs.mkdirSync(freshDir);
  const baselineTime = '2026-12-20T00:00:00.000Z';
  const article = (name: string, sourceUrl: string) => ({
    name,
    url: sourceUrl + name,
    sourceUrl,
    publishedAt: '2026-12-20T00:00:00.000Z',
  });
  const makeConfig = (options: Record<string, any> = {}) => ({
    site: {
      rss: { cacheDir: dir },
      github: { username: options.username || 'tester', cacheDir: dir },
    },
    navigation: [{ id: 'articles' }, { id: 'projects' }],
    pages: {
      articles: {
        template: 'articles',
        categories: [
          {
            sites: options.articleSites || [
              { url: 'https://a.example/' },
              { url: 'https://b.example/' },
            ],
          },
        ],
      },
      projects: {
        template: 'projects',
        categories: [
          {
            sites: options.repoSites || [
              { url: 'https://github.com/a/one' },
              { url: 'https://github.com/b/two' },
            ],
          },
        ],
      },
    },
    snapshot: {
      cacheDir: freshDir,
      externalData: {
        articles: {
          articles: {
            items: [
              article('旧甲', 'https://a.example/'),
              article('旧乙', 'https://b.example/'),
              article('已删来源旧文', 'https://gone.example/'),
            ],
            meta: {
              generatedAt: baselineTime,
              sources: [
                {
                  name: '甲站',
                  url: 'https://a.example/',
                  lastSuccessAt: baselineTime,
                  lastAttemptAt: baselineTime,
                  result: 'success',
                },
                {
                  name: '乙站',
                  url: 'https://b.example/',
                  lastSuccessAt: baselineTime,
                  lastAttemptAt: baselineTime,
                  result: 'success',
                },
              ],
            },
          },
        },
        projects: {
          projects: {
            repoMetaMap: {
              'https://github.com/a/one': { stars: 1 },
              'https://github.com/b/two': { stars: 2 },
              'https://github.com/gone/repo': { stars: 9 },
            },
            repoSources: [
              {
                name: 'a/one',
                url: 'https://github.com/a/one',
                lastSuccessAt: baselineTime,
                lastAttemptAt: baselineTime,
                result: 'success',
              },
              {
                name: 'b/two',
                url: 'https://github.com/b/two',
                lastSuccessAt: baselineTime,
                lastAttemptAt: baselineTime,
                result: 'success',
              },
            ],
            heatmap: {
              html: '<div class="heatmap">old heatmap</div>',
              meta: {
                generatedAt: baselineTime,
                username: 'tester',
                sources: [
                  {
                    name: 'github-contributions',
                    url: 'https://github.com/users/tester/contributions',
                    lastSuccessAt: baselineTime,
                    lastAttemptAt: baselineTime,
                    result: 'success',
                  },
                ],
              },
              sources: [
                {
                  name: 'github-contributions',
                  url: 'https://github.com/users/tester/contributions',
                  lastSuccessAt: baselineTime,
                  lastAttemptAt: baselineTime,
                  result: 'success',
                },
              ],
            },
          },
        },
      },
    },
  });

  try {
    fs.writeFileSync(
      path.join(freshDir, 'articles.feed-cache.json'),
      JSON.stringify({
        pageId: 'articles',
        generatedAt: '2026-12-31T00:00:00.000Z',
        articles: [
          {
            title: '新甲',
            url: 'https://a.example/new',
            sourceUrl: 'https://a.example/',
            publishedAt: '2026-12-31T00:00:00.000Z',
          },
        ],
        sources: [
          {
            name: '甲站',
            url: 'https://a.example/',
            lastSuccessAt: '2026-12-31T00:00:00.000Z',
            lastAttemptAt: '2026-12-31T00:00:00.000Z',
            result: 'success',
          },
          {
            name: '乙站',
            url: 'https://b.example/',
            lastSuccessAt: null,
            lastAttemptAt: '2026-12-31T00:00:00.000Z',
            result: 'failed',
          },
        ],
        stats: { successSites: 1 },
      })
    );
    fs.writeFileSync(
      path.join(freshDir, 'projects.repo-cache.json'),
      JSON.stringify({
        pageId: 'projects',
        generatedAt: '2026-12-31T00:00:00.000Z',
        repos: [{ url: 'https://github.com/a/one', stars: 42 }],
        sources: [
          {
            name: 'a/one',
            url: 'https://github.com/a/one',
            lastSuccessAt: '2026-12-31T00:00:00.000Z',
            lastAttemptAt: '2026-12-31T00:00:00.000Z',
            result: 'success',
          },
          {
            name: 'b/two',
            url: 'https://github.com/b/two',
            lastSuccessAt: null,
            lastAttemptAt: '2026-12-31T00:00:00.000Z',
            result: 'failed',
          },
        ],
      })
    );
    fs.writeFileSync(
      path.join(freshDir, 'projects.heatmap-cache.json'),
      JSON.stringify({
        pageId: 'projects',
        username: 'tester',
        generatedAt: '2026-12-31T00:00:00.000Z',
        sourceUrl: 'https://github.com/users/tester/contributions',
        html: '<div class="heatmap">fresh heatmap</div>',
        sources: [
          {
            name: 'github-contributions',
            url: 'https://github.com/users/tester/contributions',
            lastSuccessAt: null,
            lastAttemptAt: '2026-12-31T00:00:00.000Z',
            result: 'failed',
          },
        ],
      })
    );

    const result = collectSiteExternalData(makeConfig());
    assert.deepEqual(result.articles.articles.items.map((item: any) => item.name).sort(), [
      '新甲',
      '旧乙',
    ]);
    assert.deepEqual(
      result.articles.articles.meta.staleSources.map((item: any) => [
        item.name,
        item.lastSuccessAt,
      ]),
      [['乙站', baselineTime]]
    );
    assert.deepEqual(result.articles.articles.meta.failedSources, []);

    assert.equal(result.projects.projects.repoMetaMap.get('https://github.com/a/one').stars, 42);
    assert.equal(result.projects.projects.repoMetaMap.get('https://github.com/b/two').stars, 2);
    assert.deepEqual(
      result.projects.projects.repoStaleSources.map((item: any) => [item.name, item.lastSuccessAt]),
      [['b/two', baselineTime]]
    );
    assert.match(result.projects.projects.heatmap.html, /fresh heatmap/);
    assert.deepEqual(
      result.projects.projects.heatmap.meta.staleSources.map((item: any) => item.lastSuccessAt),
      [baselineTime]
    );

    const removed = collectSiteExternalData(
      makeConfig({
        articleSites: [{ url: 'https://a.example/' }],
        repoSites: [{ url: 'https://github.com/a/one' }],
      })
    );
    assert.deepEqual(
      removed.articles.articles.items.map((item: any) => item.name),
      ['新甲']
    );
    assert.deepEqual(removed.articles.articles.meta.staleSources, []);
    assert.deepEqual(removed.projects.projects.repoStaleSources, []);

    const renamed = collectSiteExternalData(makeConfig({ username: 'other' }));
    assert.equal(renamed.projects.projects.heatmap, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
