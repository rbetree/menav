const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const yaml = require('js-yaml');

const {
  getConfigValidationErrors,
  loadConfig,
  loadModularConfig,
} = require('../src/lib/config/index.ts');
const { diagnoseConfigDirectory } = require('../src/lib/config/diagnostics.ts');
const { buildSiteModel } = require('../src/lib/site-model/index.ts');
const { buildSearchIndex } = require('../src/lib/search-index/index.ts');
const { generateFontLinks } = require('../src/lib/html/fonts.ts');
const { createSeed } = require('../scripts/lib/seed.ts');
const { configFromSnapshot } = require('../src/lib/config/snapshot.ts');

const repoRoot = path.resolve(__dirname, '..');
const registerScript = path.join(repoRoot, 'scripts', 'register-ts.cjs');
const initScript = path.join(repoRoot, 'scripts', 'init-config.ts');
const minimalTemplateDir = path.join(repoRoot, 'config', 'templates', 'minimal');
const defaultConfigDir = path.join(repoRoot, 'config', '_default');

function readYaml(filePath) {
  return yaml.load(fs.readFileSync(filePath, 'utf8'));
}

function runInit(cwd, args = []) {
  return spawnSync(process.execPath, ['-r', registerScript, initScript, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function withEnv(name, value, callback) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return callback();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

function copyMinimalTemplate(tmpDir) {
  fs.cpSync(minimalTemplateDir, path.join(tmpDir, 'config', 'templates', 'minimal'), {
    recursive: true,
  });
}

function assertSiteModelAndSearch(config, options = {}) {
  const { requireItems = true } = options;
  const model = buildSiteModel({ config, externalData: {} });
  assert.deepEqual(
    model.navigationData.map((item) => item.id),
    config.navigation.map((item) => item.id)
  );
  assert.ok(model.pages.length > 0);
  const index = buildSearchIndex(model);
  assert.equal(index.schemaVersion, 1);
  assert.ok(Array.isArray(index.items));
  if (requireItems) assert.ok(index.items.length > 0);
  return { model, index };
}

test('最小模板：仅含常用与书签两页，不含作者个人信息、社交、外部聚合与外部图标请求', () => {
  const files = fs
    .readdirSync(minimalTemplateDir, { recursive: true })
    .map((entry) => String(entry).split(path.sep).join('/'))
    .filter((entry) => entry.includes('.'))
    .sort();
  assert.deepEqual(files, ['pages/bookmarks.yml', 'pages/common.yml', 'site.yml']);

  const site = readYaml(path.join(minimalTemplateDir, 'site.yml'));
  assert.deepEqual(
    site.navigation.map((item) => item.id),
    ['common', 'bookmarks']
  );
  assert.equal(site.author, undefined);
  assert.equal(site.social, undefined);
  assert.equal(site.rss, undefined);
  assert.equal(site.github, undefined);
  assert.equal(site.admin_url, undefined);
  assert.equal(site.url, undefined);
  assert.equal(site.og, undefined);

  assert.equal(site.icons.mode, 'manual');
  assert.equal(site.fonts.source, 'css');
  assert.equal(site.fonts.cssUrl, './assets/fonts/wenkai/style.css');
  assert.equal(site.fonts.family, 'LXGW WenKai, system-ui, sans-serif');

  for (const pageFile of ['common.yml', 'bookmarks.yml']) {
    const page = readYaml(path.join(minimalTemplateDir, 'pages', pageFile));
    const sites = page.categories.flatMap((category) => category.sites);
    assert.ok(sites.length > 0, `${pageFile} 应包含示例站点`);
    sites.forEach((item) => {
      assert.match(item.icon, /^fa[bsr]? fa-[a-z0-9-]+$/);
      assert.equal(item.faviconUrl, undefined);
    });
  }
});

test('最小模板与默认示例经过同一校验且无诊断', () => {
  for (const dir of [defaultConfigDir, minimalTemplateDir]) {
    const config = loadModularConfig(dir);
    assert.deepEqual(getConfigValidationErrors(config), []);
    const diagnostics = diagnoseConfigDirectory(dir, { rootDir: dir });
    assert.deepEqual(diagnostics, []);
  }
});

test('最小模板：init-config --template minimal 生成可加载配置并沿用内置文楷与本地图标', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-minimal-init-'));
  try {
    copyMinimalTemplate(tmpDir);
    const result = runInit(tmpDir, ['--template', 'minimal']);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const userDir = path.join(tmpDir, 'config', 'user');
    assert.ok(fs.existsSync(path.join(userDir, 'site.yml')));
    assert.ok(fs.existsSync(path.join(userDir, 'pages', 'common.yml')));
    assert.ok(fs.existsSync(path.join(userDir, 'pages', 'bookmarks.yml')));
    assert.equal(fs.existsSync(path.join(userDir, 'pages', 'projects.yml')), false);
    assert.equal(fs.existsSync(path.join(userDir, 'pages', 'articles.yml')), false);
    assert.equal(fs.existsSync(path.join(userDir, 'pages', 'content.yml')), false);

    const config = withEnv('MENAV_CONFIG_DIR', userDir, () => loadConfig());
    assert.deepEqual(
      config.navigation.map((item) => item.id),
      ['common', 'bookmarks']
    );
    assert.deepEqual(Object.keys(config.pages).sort(), ['bookmarks', 'common']);
    assert.equal(config.site.author, 'MeNav User');
    assert.equal(config.icons.mode, 'manual');
    assert.equal(config.social.length, 0);
    assert.equal(config.rss, undefined);
    assert.equal(config.github, undefined);
    assert.equal(config.fonts.source, 'css');
    assert.equal(config.fonts.cssUrl, './assets/fonts/wenkai/style.css');

    const fontLinks = generateFontLinks(config);
    assert.match(fontLinks, /assets\/fonts\/wenkai\/style\.css/);
    assert.doesNotMatch(fontLinks, /https?:\/\//);

    assertSiteModelAndSearch(config);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('最小模板：重复执行 init 不覆盖，已有 config/user 不静默补齐缺失文件', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-minimal-repeat-'));
  try {
    copyMinimalTemplate(tmpDir);
    const first = runInit(tmpDir, ['--template', 'minimal']);
    assert.equal(first.status, 0, first.stderr || first.stdout);

    const userSite = path.join(tmpDir, 'config', 'user', 'site.yml');
    fs.writeFileSync(userSite, 'title: 用户自定义\n', 'utf8');
    fs.rmSync(path.join(tmpDir, 'config', 'user', 'pages', 'bookmarks.yml'));

    const second = runInit(tmpDir, ['--template', 'minimal']);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.equal(fs.readFileSync(userSite, 'utf8'), 'title: 用户自定义\n');
    assert.equal(
      fs.existsSync(path.join(tmpDir, 'config', 'user', 'pages', 'bookmarks.yml')),
      false
    );

    const third = runInit(tmpDir, []);
    assert.equal(third.status, 0, third.stderr || third.stdout);
    assert.equal(fs.readFileSync(userSite, 'utf8'), 'title: 用户自定义\n');
    assert.equal(
      fs.existsSync(path.join(tmpDir, 'config', 'user', 'pages', 'bookmarks.yml')),
      false
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('最小模板：未知模板或未知参数应失败且不创建 config/user', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-minimal-invalid-'));
  try {
    copyMinimalTemplate(tmpDir);
    const invalidTemplate = runInit(tmpDir, ['--template', 'nope']);
    assert.equal(invalidTemplate.status, 1);
    assert.match(invalidTemplate.stderr + invalidTemplate.stdout, /未知模板/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'config', 'user')), false);

    const invalidArg = runInit(tmpDir, ['--unknown']);
    assert.equal(invalidArg.status, 1);
    assert.match(invalidArg.stderr + invalidArg.stdout, /未知参数/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'config', 'user')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('样例矩阵：示例、最小配置、旧站与快照均通过加载、校验、模型与搜索索引', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-config-matrix-'));
  try {
    const exampleConfig = withEnv('MENAV_CONFIG_DIR', defaultConfigDir, () => loadConfig());
    assert.deepEqual(getConfigValidationErrors(exampleConfig), []);
    assertSiteModelAndSearch(exampleConfig);

    copyMinimalTemplate(tmpDir);
    const initResult = runInit(tmpDir, ['--template', 'minimal']);
    assert.equal(initResult.status, 0, initResult.stderr || initResult.stdout);
    const minimalDir = path.join(tmpDir, 'config', 'user');
    const minimalConfig = withEnv('MENAV_CONFIG_DIR', minimalDir, () => loadConfig());
    assert.deepEqual(getConfigValidationErrors(minimalConfig), []);
    assertSiteModelAndSearch(minimalConfig);

    const oldSiteDir = path.join(tmpDir, 'old-site');
    fs.mkdirSync(path.join(oldSiteDir, 'pages'), { recursive: true });
    fs.writeFileSync(
      path.join(oldSiteDir, 'site.yml'),
      [
        'title: 旧站',
        'navigation:',
        '  - name: 常用',
        '    id: common',
        '  - name: 书签',
        '    id: bookmarks',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(oldSiteDir, 'pages', 'common.yml'),
      ['title: 常用', 'categories: []', ''].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(oldSiteDir, 'pages', 'bookmarks.yml'),
      ['title: 书签', 'template: bookmarks', 'categories: []', ''].join('\n'),
      'utf8'
    );
    const oldSiteConfig = withEnv('MENAV_CONFIG_DIR', oldSiteDir, () => loadConfig());
    assert.deepEqual(getConfigValidationErrors(oldSiteConfig), []);
    assert.equal(oldSiteConfig.fonts.source, 'system');
    assert.equal(oldSiteConfig.icons.mode, 'favicon');
    assertSiteModelAndSearch(oldSiteConfig, { requireItems: false });

    const seed = createSeed(minimalConfig);
    const snapshot = configFromSnapshot({
      schemaVersion: 1,
      revision: 1,
      updatedAt: '2026-12-31T00:00:00.000Z',
      settings: seed.settings,
      pages: seed.pages,
    });
    const snapshotFile = path.join(tmpDir, 'snapshot.json');
    fs.writeFileSync(
      snapshotFile,
      JSON.stringify({
        schemaVersion: 1,
        revision: 1,
        updatedAt: '2026-12-31T00:00:00.000Z',
        settings: seed.settings,
        pages: seed.pages,
      }),
      'utf8'
    );
    const snapshotConfig = withEnv('MENAV_SNAPSHOT_FILE', snapshotFile, () =>
      withEnv('MENAV_CONFIG_DIR', path.join(tmpDir, 'missing-config'), () => loadConfig())
    );
    assert.deepEqual(
      snapshotConfig.navigation.map((item) => item.id),
      ['common', 'bookmarks']
    );
    assert.equal(snapshotConfig.fonts.source, 'css');
    assert.equal(snapshotConfig.fonts.cssUrl, './assets/fonts/wenkai/style.css');
    assert.deepEqual(getConfigValidationErrors(snapshotConfig), []);
    assert.equal(snapshot.pages.common.title, '常用');
    assertSiteModelAndSearch(snapshotConfig);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
