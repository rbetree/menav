const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { ensureConfigDefaults } = require('../src/lib/config/normalizer.ts');
const { generateFontCss, generateFontLinks } = require('../src/lib/html/fonts.ts');
const { loadConfig } = require('../src/lib/config/index.ts');

const SYSTEM_STACK =
  "system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif";
const repoRoot = path.resolve(__dirname, '..');
const DEFAULT_FONT_CSS_URL = './assets/fonts/wenkai/style.css';
const DEFAULT_FONT_FAMILY = 'LXGW WenKai, system-ui, sans-serif';

function restoreEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function assertWenkaiFonts(config) {
  assert.equal(config.fonts.source, 'css');
  assert.equal(config.fonts.cssUrl, DEFAULT_FONT_CSS_URL);
  assert.equal(config.fonts.family, DEFAULT_FONT_FAMILY);
  assert.equal(config.fonts.weight, 'normal');
  assert.equal(config.fonts.preload, false);

  const links = generateFontLinks(config);
  assert.match(links, /<link rel="stylesheet" href="\.\/assets\/fonts\/wenkai\/style\.css">/);
  assert.doesNotMatch(links, /https?:\/\//);
  assert.doesNotMatch(links, /rel="preload"/);

  const css = generateFontCss(config);
  assert.match(css, /--font-body: "LXGW WenKai", system-ui, sans-serif;/);
  assert.match(css, /--font-weight-body: normal;/);
}

test('字体默认：fonts 缺失或为空对象时使用系统字体，不注入第三方请求', () => {
  for (const config of [{}, { fonts: {} }, { fonts: null }, { fonts: { source: '' } }]) {
    const normalized = ensureConfigDefaults(config);
    assert.equal(normalized.fonts.source, 'system');
    assert.equal(normalized.fonts.family, SYSTEM_STACK);
    assert.equal(normalized.fonts.weight, 'normal');
    assert.equal(normalized.fonts.cssUrl, undefined);
    assert.equal(generateFontLinks(normalized), '');
    assert.doesNotMatch(generateFontCss(normalized), /zeoseven/);
  }
});

test('字体默认：source 存在而其他字段缺省时不补第三方地址', () => {
  const systemFonts = ensureConfigDefaults({ fonts: { source: 'system' } });
  assert.equal(systemFonts.fonts.source, 'system');
  assert.equal(systemFonts.fonts.family, SYSTEM_STACK);
  assert.equal(systemFonts.fonts.cssUrl, undefined);
  assert.equal(generateFontLinks(systemFonts), '');

  const cssWithoutUrl = ensureConfigDefaults({ fonts: { source: 'css', family: 'Custom Sans' } });
  assert.equal(cssWithoutUrl.fonts.source, 'css');
  assert.equal(cssWithoutUrl.fonts.family, 'Custom Sans');
  assert.equal(cssWithoutUrl.fonts.cssUrl, undefined);
  assert.equal(generateFontLinks(cssWithoutUrl), '');

  const googleWithoutFamily = ensureConfigDefaults({ fonts: { source: 'google' } });
  assert.equal(googleWithoutFamily.fonts.source, 'google');
  assert.equal(googleWithoutFamily.fonts.family, '');
  assert.equal(generateFontLinks(googleWithoutFamily), '');
});

test('字体配置：明确选择 css/google 时保留来源与自定义字段', () => {
  const cssConfig = ensureConfigDefaults({
    fonts: {
      source: 'css',
      cssUrl: 'https://fonts.example.com/custom.css',
      family: 'LXGW WenKai',
      preload: true,
    },
  });
  assert.equal(cssConfig.fonts.source, 'css');
  assert.equal(cssConfig.fonts.cssUrl, 'https://fonts.example.com/custom.css');
  assert.equal(cssConfig.fonts.family, 'LXGW WenKai');
  const cssLinks = generateFontLinks(cssConfig);
  assert.match(cssLinks, /https:\/\/fonts\.example\.com\/custom\.css/);
  assert.doesNotMatch(cssLinks, /zeoseven/);

  const googleConfig = ensureConfigDefaults({
    fonts: { source: 'google', family: 'Noto Sans SC', weight: 400 },
  });
  assert.equal(googleConfig.fonts.source, 'google');
  assert.equal(googleConfig.fonts.family, 'Noto Sans SC');
  const googleLinks = generateFontLinks(googleConfig);
  assert.match(googleLinks, /fonts\.googleapis\.com/);
  assert.match(googleLinks, /Noto\+Sans\+SC/);
  assert.doesNotMatch(googleLinks, /zeoseven/);
});

test('字体兼容：临时配置缺少 fonts 时保持系统字体且不产生第三方字体链接', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-fonts-default-'));
  const previousConfigDir = process.env.MENAV_CONFIG_DIR;

  try {
    process.env.MENAV_CONFIG_DIR = path.join(tmpDir, 'config');
    fs.mkdirSync(path.join(tmpDir, 'config', 'pages'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'config', 'site.yml'),
      ['title: Default', 'navigation:', '  - name: 默认页', '    id: default-only', ''].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'config', 'pages', 'default-only.yml'),
      ['title: 默认页', 'template: page', 'categories: []', ''].join('\n'),
      'utf8'
    );

    const config = loadConfig();
    assert.equal(config.fonts.source, 'system');
    assert.equal(config.fonts.cssUrl, undefined);
    assert.equal(generateFontLinks(config), '');
    assert.doesNotMatch(JSON.stringify(config.fonts), /zeoseven/);
    assert.doesNotMatch(JSON.stringify(config.fonts), /wenkai/);
  } finally {
    restoreEnv('MENAV_CONFIG_DIR', previousConfigDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('字体配置：仓库默认配置显式使用内置霞鹜文楷且不请求外部字体', () => {
  const previousConfigDir = process.env.MENAV_CONFIG_DIR;

  try {
    process.env.MENAV_CONFIG_DIR = path.join(repoRoot, 'config', '_default');
    assertWenkaiFonts(loadConfig());
  } finally {
    restoreEnv('MENAV_CONFIG_DIR', previousConfigDir);
  }
});

test('字体配置：init-config 初始化副本保留内置霞鹜文楷设置', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-fonts-init-'));
  const previousConfigDir = process.env.MENAV_CONFIG_DIR;

  try {
    fs.cpSync(path.join(repoRoot, 'config', '_default'), path.join(tmpDir, 'config', '_default'), {
      recursive: true,
    });
    const registerScript = path.join(repoRoot, 'scripts', 'register-ts.cjs');
    const initScript = path.join(repoRoot, 'scripts', 'init-config.ts');
    const result = spawnSync(process.execPath, ['-r', registerScript, initScript], {
      cwd: tmpDir,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const userSite = fs.readFileSync(path.join(tmpDir, 'config', 'user', 'site.yml'), 'utf8');
    assert.match(userSite, /cssUrl: \.\/assets\/fonts\/wenkai\/style\.css/);
    assert.match(userSite, /family: LXGW WenKai, system-ui, sans-serif/);

    process.env.MENAV_CONFIG_DIR = path.join(tmpDir, 'config', 'user');
    assertWenkaiFonts(loadConfig());
  } finally {
    restoreEnv('MENAV_CONFIG_DIR', previousConfigDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
