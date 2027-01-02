const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { prepareWenkaiFontAssets } = require('../scripts/lib/public-assets.ts');

const repoRoot = path.resolve(__dirname, '..');
const BUILTIN_CSS_URL = './assets/fonts/wenkai/style.css';
const PACKAGE_NAME = 'lxgw-wenkai-webfont';

function createLogger() {
  const warnings = [];
  return {
    warnings,
    warn(message, meta) {
      warnings.push({ message, meta });
    },
  };
}

function fontFace(weight, file) {
  return [
    '@font-face {',
    "  font-family: 'LXGW WenKai';",
    '  font-style: normal;',
    `  font-weight: ${weight};`,
    '  font-display: swap;',
    `  src: url('./files/${file}') format('woff2');`,
    '  unicode-range: U+4e00-9fff;',
    '}',
    '',
  ].join('\n');
}

function createFakeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-wenkai-'));
  const packageRoot = path.join(root, 'node_modules', PACKAGE_NAME);
  fs.mkdirSync(path.join(packageRoot, 'files'), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, 'lxgwwenkai-regular.css'),
    fontFace(400, 'regular-1.woff2') + fontFace(400, 'regular-2.woff2'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(packageRoot, 'lxgwwenkai-bold.css'),
    fontFace(700, 'bold-1.woff2'),
    'utf8'
  );
  for (const file of ['regular-1.woff2', 'regular-2.woff2', 'bold-1.woff2', 'light-1.woff2']) {
    fs.writeFileSync(path.join(packageRoot, 'files', file), file, 'utf8');
  }
  fs.writeFileSync(path.join(packageRoot, 'OFL.txt'), 'OFL', 'utf8');
  fs.writeFileSync(path.join(packageRoot, 'LICENSE'), 'LICENSE', 'utf8');
  return { root, packageRoot, publicDir: path.join(root, 'public') };
}

function cssUrls(css) {
  return [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((match) => match[1].trim());
}

test('内置文楷：生成 400/700 分片与合并 CSS，保留 unicode-range、swap 和许可', () => {
  const project = createFakeProject();
  try {
    const logger = createLogger();
    prepareWenkaiFontAssets({ fonts: { source: 'css', cssUrl: BUILTIN_CSS_URL } }, logger, {
      cwd: project.root,
      publicDir: project.publicDir,
    });

    const destDir = path.join(project.publicDir, 'assets', 'fonts', 'wenkai');
    const css = fs.readFileSync(path.join(destDir, 'style.css'), 'utf8');
    assert.doesNotMatch(css, /@import/);
    assert.match(css, /font-weight: 400;/);
    assert.match(css, /font-weight: 700;/);
    assert.match(css, /font-display: swap;/);
    assert.match(css, /unicode-range: U\+4e00-9fff;/);
    assert.match(css, /lxgw-wenkai-webfont@1\.7\.0/);

    const urls = cssUrls(css);
    assert.deepEqual(urls.sort(), [
      './files/bold-1.woff2',
      './files/regular-1.woff2',
      './files/regular-2.woff2',
    ]);
    urls.forEach((url) => assert.ok(fs.existsSync(path.join(destDir, url)), url));
    assert.equal(fs.existsSync(path.join(destDir, 'files', 'light-1.woff2')), false);
    assert.equal(fs.readFileSync(path.join(destDir, 'OFL.txt'), 'utf8'), 'OFL');
    assert.equal(fs.readFileSync(path.join(destDir, 'LICENSE'), 'utf8'), 'LICENSE');
    assert.deepEqual(logger.warnings, []);
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test('内置文楷：接受不带 ./ 的相对地址', () => {
  const project = createFakeProject();
  try {
    prepareWenkaiFontAssets(
      { fonts: { source: 'css', cssUrl: 'assets/fonts/wenkai/style.css' } },
      createLogger(),
      { cwd: project.root, publicDir: project.publicDir }
    );
    assert.ok(
      fs.existsSync(path.join(project.publicDir, 'assets', 'fonts', 'wenkai', 'style.css'))
    );
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test('内置文楷：显式系统字体、自定义 CSS 或 Google 字体时不生成内置字体资源', () => {
  const configs = [
    {},
    { fonts: {} },
    { fonts: { source: 'system', family: 'system-ui, sans-serif' } },
    { fonts: { source: 'css', cssUrl: 'https://fonts.example.com/custom.css' } },
    { fonts: { source: 'css', cssUrl: './assets/fonts/wenkai/custom.css' } },
    { fonts: { source: 'google', family: 'Noto Sans SC' } },
  ];

  for (const config of configs) {
    const project = createFakeProject();
    try {
      prepareWenkaiFontAssets(config, createLogger(), {
        cwd: project.root,
        publicDir: project.publicDir,
      });
      assert.equal(fs.existsSync(path.join(project.publicDir, 'assets', 'fonts', 'wenkai')), false);
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  }
});

test('内置文楷：缺少依赖、分片、许可或地址不受支持时抛出可定位错误', () => {
  const missingPackage = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-wenkai-missing-'));
  try {
    assert.throws(
      () =>
        prepareWenkaiFontAssets(
          { fonts: { source: 'css', cssUrl: BUILTIN_CSS_URL } },
          createLogger(),
          { cwd: missingPackage, publicDir: path.join(missingPackage, 'public') }
        ),
      /lxgw-wenkai-webfont@1\.7\.0/
    );
  } finally {
    fs.rmSync(missingPackage, { recursive: true, force: true });
  }

  {
    const project = createFakeProject();
    try {
      fs.rmSync(path.join(project.packageRoot, 'files', 'regular-2.woff2'));
      assert.throws(
        () =>
          prepareWenkaiFontAssets(
            { fonts: { source: 'css', cssUrl: BUILTIN_CSS_URL } },
            createLogger(),
            { cwd: project.root, publicDir: project.publicDir }
          ),
        /霞鹜文楷字体资源缺失：files\/regular-2\.woff2/
      );
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  }

  {
    const project = createFakeProject();
    try {
      fs.writeFileSync(
        path.join(project.packageRoot, 'lxgwwenkai-bold.css'),
        fontFace(700, 'bold-1.woff2').replace(
          './files/bold-1.woff2',
          'https://cdn.example.com/b.woff2'
        ),
        'utf8'
      );
      assert.throws(
        () =>
          prepareWenkaiFontAssets(
            { fonts: { source: 'css', cssUrl: BUILTIN_CSS_URL } },
            createLogger(),
            { cwd: project.root, publicDir: project.publicDir }
          ),
        /不受支持的地址/
      );
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  }

  {
    const project = createFakeProject();
    try {
      fs.rmSync(path.join(project.packageRoot, 'OFL.txt'));
      assert.throws(
        () =>
          prepareWenkaiFontAssets(
            { fonts: { source: 'css', cssUrl: BUILTIN_CSS_URL } },
            createLogger(),
            { cwd: project.root, publicDir: project.publicDir }
          ),
        /许可文件缺失：OFL\.txt/
      );
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  }
});

test('内置文楷：真实 lxgw-wenkai-webfont@1.7.0 生成 194 个 400/700 分片并逐一校验地址', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(packageJson.dependencies[PACKAGE_NAME], '1.7.0');
  const installed = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'node_modules', PACKAGE_NAME, 'package.json'), 'utf8')
  );
  assert.equal(installed.version, '1.7.0');

  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-wenkai-real-'));
  try {
    prepareWenkaiFontAssets({ fonts: { source: 'css', cssUrl: BUILTIN_CSS_URL } }, createLogger(), {
      cwd: repoRoot,
      publicDir,
    });

    const destDir = path.join(publicDir, 'assets', 'fonts', 'wenkai');
    const css = fs.readFileSync(path.join(destDir, 'style.css'), 'utf8');
    assert.doesNotMatch(css, /@import/);
    assert.match(css, /font-weight: 400;/);
    assert.match(css, /font-weight: 700;/);
    assert.doesNotMatch(css, /font-weight: 300;/);
    assert.match(css, /font-display: swap;/);

    const urls = cssUrls(css);
    assert.equal(new Set(urls).size, 194);
    urls.forEach((url) => assert.ok(fs.existsSync(path.join(destDir, url)), url));
    const copied = fs.readdirSync(path.join(destDir, 'files'));
    assert.equal(copied.length, 194);
    assert.ok(copied.every((file) => /-(regular|bold)-subset-\d+\.woff2$/.test(file)));
    assert.ok(fs.existsSync(path.join(destDir, 'OFL.txt')));
    assert.ok(fs.existsSync(path.join(destDir, 'LICENSE')));
  } finally {
    fs.rmSync(publicDir, { recursive: true, force: true });
  }
});
