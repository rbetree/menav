const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { runVerify: runVerifyCli } = require('../scripts/lib/verify/run-verify.cjs');
const { computeIndexContentVersion } = require('../scripts/lib/verify/site-verifier.cjs');
const { computeSearchIndexContentVersion } = require('../src/lib/search-index/index.ts');
const { createCapture } = require('./helpers/setup-test-utils.ts');

function makeFixture(options = {}) {
  const pageIds = options.pageIds || ['common', 'bookmarks'];
  const homePageId = options.homePageId || 'common';
  const items = options.items || [
    {
      pageId: 'common',
      title: '知乎',
      description: '问答社区',
      url: 'https://www.zhihu.com/',
      icon: 'fas fa-link',
      type: 'site',
      searchText: '知乎 https://www.zhihu.com/',
    },
    {
      pageId: 'bookmarks',
      title: '示例书签',
      description: '示例',
      url: 'https://example.com/',
      icon: 'fas fa-link',
      type: 'site',
      searchText: '示例书签 示例',
    },
  ];
  const index = { schemaVersion: 1, items };
  const computedVersion = computeIndexContentVersion(index);
  const searchIndexUrl =
    options.searchIndexUrl === undefined
      ? `./search-index.json?v=${computedVersion}`
      : options.searchIndexUrl;
  const config = {
    version: options.version || '2.0.0',
    timestamp: '2026-01-01T00:00:00.000Z',
    searchIndexUrl,
    data: {
      homePageId,
      pageRegistry: pageIds.map((id) => ({ id, name: id })),
      pageTemplates: {},
    },
  };
  const styleHref = options.absoluteAsset ? '/assets/style.css?v=abc' : './assets/style.css?v=abc';
  const fontSheetHref = options.absoluteFontSheet
    ? '/assets/fonts/wenkai/style.css'
    : './assets/fonts/wenkai/style.css';
  const template =
    pageIds.includes('bookmarks') && !options.omitPageStructure
      ? '<template data-page-template="bookmarks"><div class="page" id="bookmarks"></div></template>'
      : '';
  const fontLink = options.omitFonts ? '' : `<link rel="stylesheet" href="${fontSheetHref}">`;
  const html = [
    '<!doctype html><html><head>',
    `<script id="menav-runtime-config" type="application/json">${JSON.stringify(config)}</script>`,
    `<link rel="stylesheet" href="${styleHref}">`,
    fontLink,
    '<script src="./script.js?v=def" defer></script>',
    '</head><body>',
    `<div class="page active" id="${homePageId}"></div>`,
    template,
    '</body></html>',
  ].join('');

  const manifest =
    options.dynamicManifest === true
      ? { publicationId: 'job-1', revision: 3 }
      : {
          schemaVersion: 1,
          buildId: 'abc123def456',
          version: options.version || '2.0.0',
          commit: options.commit === undefined ? 'a'.repeat(40) : options.commit,
          indexVersion: options.manifestIndexVersion || computedVersion,
        };

  const files = {
    'index.html': html,
    'assets/style.css': 'body{}',
    'script.js': 'void 0',
  };
  if (!options.missingIndex) files['search-index.json'] = JSON.stringify(index);
  if (!options.missingManifest) {
    files['menav-build.json'] =
      options.manifestContent === undefined ? JSON.stringify(manifest) : options.manifestContent;
  }
  if (!options.omitFonts) {
    files['assets/fonts/wenkai/style.css'] =
      options.fontCss || "@font-face{src:url('./files/a.woff2');}";
    if (!options.missingFontFiles) {
      files['assets/fonts/wenkai/files/a.woff2'] = 'font-a';
      files['assets/fonts/wenkai/files/b.woff2'] = 'font-b';
    }
  }
  return { index, config, html, computedVersion, manifest, files };
}

function startFixtureServer(files, options = {}) {
  return new Promise((resolve) => {
    const prefix = options.prefix || '/';
    const server = http.createServer((req, res) => {
      const respond = () => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = url.pathname;
        if (prefix !== '/' && !pathname.startsWith(prefix)) {
          res.statusCode = 404;
          res.end('not found');
          return;
        }
        const relative =
          prefix === '/' ? pathname.replace(/^\//, '') : pathname.slice(prefix.length);
        let key = relative === '' || relative.endsWith('/') ? 'index.html' : relative;
        if (options.fallbackAll) key = 'index.html';
        const body = files[key];
        if (body === undefined) {
          res.statusCode = 404;
          res.end('not found');
          return;
        }
        res.statusCode = 200;
        if (key.endsWith('.json')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
        else if (key.endsWith('.html')) res.setHeader('Content-Type', 'text/html; charset=utf-8');
        else if (key.endsWith('.css')) res.setHeader('Content-Type', 'text/css');
        else res.setHeader('Content-Type', 'text/javascript');
        res.end(body);
      };
      if (options.delayMs) {
        const timer = setTimeout(respond, options.delayMs);
        if (typeof timer.unref === 'function') timer.unref();
        req.on('close', () => clearTimeout(timer));
      } else {
        respond();
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      resolve({ server, port });
    });
  });
}

function closeServer(server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function runVerify(args, options = {}) {
  const stdout = createCapture();
  const stderr = createCapture();
  const code = await runVerifyCli(args, {
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: { ...process.env, NO_COLOR: '1' },
    ...options,
  });
  const text = stdout.text().trim();
  let result = null;
  try {
    result = JSON.parse(text);
  } catch {
    result = null;
  }
  return { code, result, stdout: text, stderr: stderr.text() };
}

function findCheck(result, name) {
  return result.verification.checks.find((check) => check.name === name);
}

test('verify：HTTP 检查全通过且跳过浏览器时标为部分验收', async () => {
  const fixture = makeFixture();
  const { server, port } = await startFixtureServer(fixture.files);
  try {
    const { code, result, stdout } = await runVerify([
      '--url',
      `http://127.0.0.1:${port}/`,
      '--json',
      '--no-browser',
      '--expect-version',
      '2.0.0',
    ]);
    assert.equal(code, 0);
    assert.ok(stdout.split('\n').length === 1, 'stdout 应只有一个 JSON 对象');
    assert.equal(result.target, 'site');
    assert.equal(result.mode, 'verify');
    assert.equal(result.status, 'partial');
    assert.equal(result.verification.status, 'partial');
    assert.equal(result.deployed, true);
    assert.equal(result.built, null);
    assert.equal(result.retryable, false);
    assert.ok(result.nextAction.includes('浏览器'));

    const checks = result.verification.checks;
    assert.deepEqual(
      checks.map((check) => check.name),
      [
        'homepage',
        'runtime_config',
        'expected_version',
        'page',
        'search_index',
        'index_version',
        'build_manifest',
        'search',
        'subpath_assets',
        'theme_fonts',
        'browser',
      ]
    );
    checks.forEach((check) => {
      assert.equal(
        check.status,
        check.name === 'browser' ? 'skipped' : 'ok',
        `${check.name}: ${check.detail}`
      );
    });
    assert.ok(findCheck(result, 'search').detail.includes('知乎'));
    assert.equal(findCheck(result, 'index_version').detail, `索引版本 ${fixture.computedVersion}`);
    assert.ok(findCheck(result, 'page').detail.includes('bookmarks'));
  } finally {
    await closeServer(server);
  }
});

test('verify：浏览器验收通过时标为已验证', async () => {
  const fixture = makeFixture();
  const { server, port } = await startFixtureServer(fixture.files);
  try {
    const received = [];
    const { code, result } = await runVerify(['--url', `http://127.0.0.1:${port}/`, '--json'], {
      browserCheck: async (options) => {
        received.push(options);
        return { status: 'ok', detail: '活动页面 bookmarks，搜索 zhihu 命中 知乎' };
      },
    });
    assert.equal(code, 0);
    assert.equal(result.status, 'ok');
    assert.equal(result.verification.status, 'verified');
    assert.equal(findCheck(result, 'browser').status, 'ok');
    assert.equal(result.nextAction, null);
    assert.equal(received.length, 1);
    assert.equal(received[0].page, 'bookmarks');
    assert.equal(received[0].query, 'zhihu');
    assert.equal(received[0].homePageId, 'common');
    assert.equal(received[0].url, `http://127.0.0.1:${port}/`);
  } finally {
    await closeServer(server);
  }
});

test('verify：浏览器不可用时保持部分验收，--require-browser 判为失败', async () => {
  const fixture = makeFixture();
  const { server, port } = await startFixtureServer(fixture.files);
  try {
    const skipped = await runVerify(['--url', `http://127.0.0.1:${port}/`, '--json'], {
      browserCheck: async () => ({
        status: 'skipped',
        detail: '未安装 Playwright，跳过浏览器验收',
      }),
    });
    assert.equal(skipped.code, 0);
    assert.equal(skipped.result.status, 'partial');
    assert.equal(findCheck(skipped.result, 'browser').status, 'skipped');

    const required = await runVerify(
      ['--url', `http://127.0.0.1:${port}/`, '--json', '--require-browser'],
      {
        browserCheck: async () => ({
          status: 'skipped',
          detail: '未安装 Playwright，跳过浏览器验收',
        }),
      }
    );
    assert.equal(required.code, 6);
    assert.equal(required.result.status, 'verification_failed');
    assert.equal(required.result.verification.status, 'failed');
    assert.equal(findCheck(required.result, 'browser').status, 'failed');
  } finally {
    await closeServer(server);
  }
});

test('verify：浏览器验收失败导致验证失败', async () => {
  const fixture = makeFixture();
  const { server, port } = await startFixtureServer(fixture.files);
  try {
    const { code, result } = await runVerify(['--url', `http://127.0.0.1:${port}/`, '--json'], {
      browserCheck: async () => ({
        status: 'failed',
        detail: '直达页面 bookmarks 未激活（实际 common）',
      }),
    });
    assert.equal(code, 6);
    assert.equal(result.status, 'verification_failed');
    assert.equal(findCheck(result, 'browser').status, 'failed');
  } finally {
    await closeServer(server);
  }
});

test('verify：子路径站点检查索引与资源是否保留子路径', async () => {
  const fixture = makeFixture();
  const { server, port } = await startFixtureServer(fixture.files, { prefix: '/menav/' });
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${port}/menav/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 0);
    assert.equal(result.status, 'partial');
    assert.equal(result.url, `http://127.0.0.1:${port}/menav/`);
    assert.equal(findCheck(result, 'search_index').status, 'ok');
    assert.equal(findCheck(result, 'subpath_assets').status, 'ok');
    assert.ok(findCheck(result, 'subpath_assets').detail.includes('/menav/'));
  } finally {
    await closeServer(server);
  }

  const absoluteFixture = makeFixture({ absoluteAsset: true });
  const absolute = await startFixtureServer(absoluteFixture.files, { prefix: '/menav/' });
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${absolute.port}/menav/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 6);
    assert.equal(findCheck(result, 'subpath_assets').status, 'failed');
    assert.ok(findCheck(result, 'subpath_assets').detail.includes('未保留子路径'));
  } finally {
    await closeServer(absolute.server);
  }
});

test('verify：单页回退返回 200 但页面不存在时仍判为失败', async () => {
  const fixture = makeFixture({ pageIds: ['common'] });
  const { server, port } = await startFixtureServer(fixture.files, { fallbackAll: true });
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${port}/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 6);
    assert.equal(result.status, 'verification_failed');
    assert.equal(findCheck(result, 'homepage').status, 'ok');
    assert.equal(findCheck(result, 'page').status, 'failed');
    assert.ok(findCheck(result, 'page').detail.includes('pageRegistry'));
  } finally {
    await closeServer(server);
  }
});

test('verify：页面已注册但响应缺少页面结构时判为失败', async () => {
  const fixture = makeFixture({ omitPageStructure: true });
  const { server, port } = await startFixtureServer(fixture.files, { fallbackAll: true });
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${port}/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 6);
    assert.equal(findCheck(result, 'page').status, 'failed');
    assert.ok(findCheck(result, 'page').detail.includes('缺少页面结构'));
  } finally {
    await closeServer(server);
  }
});

test('verify：版本、索引版本、搜索词与索引缺失分别判为失败', async () => {
  const fixture = makeFixture();
  const { server, port } = await startFixtureServer(fixture.files);
  const base = `http://127.0.0.1:${port}/`;
  try {
    const wrongVersion = await runVerify([
      '--url',
      base,
      '--json',
      '--no-browser',
      '--expect-version',
      '9.9.9',
    ]);
    assert.equal(wrongVersion.code, 6);
    assert.equal(findCheck(wrongVersion.result, 'expected_version').status, 'failed');

    const wrongIndexVersion = await runVerify([
      '--url',
      base,
      '--json',
      '--no-browser',
      '--expect-index-version',
      'deadbeef00',
    ]);
    assert.equal(wrongIndexVersion.code, 6);
    assert.equal(findCheck(wrongIndexVersion.result, 'index_version').status, 'failed');

    const searchMiss = await runVerify([
      '--url',
      base,
      '--json',
      '--no-browser',
      '--query',
      'nosuchterm',
    ]);
    assert.equal(searchMiss.code, 6);
    assert.equal(findCheck(searchMiss.result, 'search').status, 'failed');
  } finally {
    await closeServer(server);
  }

  const missingIndexFixture = makeFixture({ missingIndex: true });
  const missing = await startFixtureServer(missingIndexFixture.files);
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${missing.port}/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 6);
    assert.equal(findCheck(result, 'search_index').status, 'failed');
    assert.equal(findCheck(result, 'index_version').status, 'skipped');
    assert.equal(findCheck(result, 'search').status, 'skipped');
  } finally {
    await closeServer(missing.server);
  }
});

test('verify：索引地址版本与内容不一致时判为失败', async () => {
  const fixture = makeFixture({ searchIndexUrl: './search-index.json?v=deadbeef00' });
  const { server, port } = await startFixtureServer(fixture.files);
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${port}/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 6);
    assert.equal(findCheck(result, 'index_version').status, 'failed');
    assert.ok(findCheck(result, 'index_version').detail.includes('不一致'));
  } finally {
    await closeServer(server);
  }
});

test('verify：请求超时返回退出码 7 与可重试标记', async () => {
  const fixture = makeFixture();
  const { server, port } = await startFixtureServer(fixture.files, { delayMs: 1500 });
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${port}/`,
      '--json',
      '--no-browser',
      '--timeout',
      '150',
    ]);
    assert.equal(code, 7);
    assert.equal(result.status, 'timeout');
    assert.equal(result.retryable, true);
    assert.equal(result.error.code, 'timeout');
    assert.equal(result.verification.status, 'failed');
    assert.equal(findCheck(result, 'homepage').status, 'timeout');
  } finally {
    await closeServer(server);
  }
});

test('verify：参数错误返回退出码 2 且输出可解析', async () => {
  const missingUrl = await runVerify(['--json']);
  assert.equal(missingUrl.code, 2);
  assert.equal(missingUrl.result.status, 'invalid');
  assert.equal(missingUrl.result.error.code, 'invalid_arguments');

  const badProtocol = await runVerify(['--url', 'ftp://example.org/', '--json']);
  assert.equal(badProtocol.code, 2);

  const badPage = await runVerify(['--url', 'http://127.0.0.1:1/', '--page', '../x', '--json']);
  assert.equal(badPage.code, 2);

  const conflictingBrowser = await runVerify([
    '--url',
    'http://127.0.0.1:1/',
    '--no-browser',
    '--require-browser',
    '--json',
  ]);
  assert.equal(conflictingBrowser.code, 2);

  const help = await runVerify(['--help']);
  assert.equal(help.code, 0);
  assert.ok(help.stdout.includes('--url'));
});

test('verify：缺少版本清单、索引版本或提交不一致时判为失败', async () => {
  const missingFixture = makeFixture({ missingManifest: true });
  const missing = await startFixtureServer(missingFixture.files);
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${missing.port}/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 6);
    assert.equal(findCheck(result, 'build_manifest').status, 'failed');
    assert.ok(findCheck(result, 'build_manifest').detail.includes('menav-build.json'));
  } finally {
    await closeServer(missing.server);
  }

  const staleIndexFixture = makeFixture({ manifestIndexVersion: 'deadbeef00' });
  const staleIndex = await startFixtureServer(staleIndexFixture.files);
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${staleIndex.port}/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 6);
    assert.equal(findCheck(result, 'build_manifest').status, 'failed');
    assert.ok(findCheck(result, 'build_manifest').detail.includes('indexVersion'));
  } finally {
    await closeServer(staleIndex.server);
  }

  const fixture = makeFixture();
  const { server, port } = await startFixtureServer(fixture.files);
  try {
    const wrongCommit = await runVerify([
      '--url',
      `http://127.0.0.1:${port}/`,
      '--json',
      '--no-browser',
      '--expect-commit',
      'b'.repeat(40),
    ]);
    assert.equal(wrongCommit.code, 6);
    assert.equal(findCheck(wrongCommit.result, 'build_manifest').status, 'failed');
    assert.ok(findCheck(wrongCommit.result, 'build_manifest').detail.includes('期望提交'));

    const rightCommit = await runVerify([
      '--url',
      `http://127.0.0.1:${port}/`,
      '--json',
      '--no-browser',
      '--expect-commit',
      'a'.repeat(12),
    ]);
    assert.equal(rightCommit.code, 0);
    assert.equal(findCheck(rightCommit.result, 'build_manifest').status, 'ok');
  } finally {
    await closeServer(server);
  }
});

test('verify：动态后台版本标记跳过静态清单核对', async () => {
  const fixture = makeFixture({ dynamicManifest: true });
  const { server, port } = await startFixtureServer(fixture.files);
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${port}/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 0);
    assert.equal(findCheck(result, 'build_manifest').status, 'skipped');
    assert.ok(findCheck(result, 'build_manifest').detail.includes('backend:verify'));
  } finally {
    await closeServer(server);
  }
});

test('verify：主题字体缺失、未保留子路径或使用系统字体分别处理', async () => {
  const missingFontFixture = makeFixture({ missingFontFiles: true });
  const missing = await startFixtureServer(missingFontFixture.files);
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${missing.port}/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 6);
    assert.equal(findCheck(result, 'theme_fonts').status, 'failed');
    assert.ok(findCheck(result, 'theme_fonts').detail.includes('woff2'));
  } finally {
    await closeServer(missing.server);
  }

  const absoluteSheetFixture = makeFixture({ absoluteFontSheet: true });
  const absolute = await startFixtureServer(absoluteSheetFixture.files, { prefix: '/menav/' });
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${absolute.port}/menav/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 6);
    assert.equal(findCheck(result, 'theme_fonts').status, 'failed');
    assert.ok(findCheck(result, 'theme_fonts').detail.includes('未保留子路径'));
  } finally {
    await closeServer(absolute.server);
  }

  const systemFontFixture = makeFixture({ omitFonts: true });
  const system = await startFixtureServer(systemFontFixture.files);
  try {
    const { code, result } = await runVerify([
      '--url',
      `http://127.0.0.1:${system.port}/`,
      '--json',
      '--no-browser',
    ]);
    assert.equal(code, 0);
    assert.equal(findCheck(result, 'theme_fonts').status, 'skipped');
  } finally {
    await closeServer(system.server);
  }
});

test('verify：索引内容版本算法与构建侧一致', () => {
  const fixture = makeFixture();
  assert.equal(
    computeIndexContentVersion(fixture.index),
    computeSearchIndexContentVersion(fixture.index)
  );
});
