const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_OG_IMAGE_PATH,
  resolveCanonicalUrl,
  resolveOgImageMeta,
  resolveOgImageUrl,
} = require('../src/lib/html/og.ts');
const { prepareIconAssets } = require('../scripts/lib/public-assets.ts');
const { createSeed } = require('../scripts/lib/seed.ts');

function withCwd(dir, callback) {
  const originalCwd = process.cwd();
  process.chdir(dir);
  try {
    callback();
  } finally {
    process.chdir(originalCwd);
  }
}

function createLogger() {
  const warnings = [];
  return {
    warnings,
    warn(message, meta) {
      warnings.push({ message, meta });
    },
  };
}

test('分享图 URL：显式绝对地址保持原样，非法协议不输出', () => {
  assert.equal(
    resolveOgImageUrl('https://cdn.example.com/share.png?size=large', 'https://example.com'),
    'https://cdn.example.com/share.png?size=large'
  );
  assert.equal(
    resolveOgImageUrl('http://cdn.example.com/share.png', ''),
    'http://cdn.example.com/share.png'
  );
  assert.equal(resolveOgImageUrl('javascript:alert(1)', 'https://example.com'), '');
  assert.equal(resolveOgImageUrl('data:image/png;base64,AAAA', 'https://example.com'), '');
});

test('分享图 URL：相对路径按站点/OG URL 解析并保留子目录', () => {
  assert.equal(
    resolveOgImageUrl('assets/preview_dark.png', 'https://example.com'),
    'https://example.com/assets/preview_dark.png'
  );
  assert.equal(
    resolveOgImageUrl('./assets/preview_dark.png', 'https://example.com/'),
    'https://example.com/assets/preview_dark.png'
  );
  assert.equal(
    resolveOgImageUrl('assets/preview_dark.png', 'https://user.github.io/menav'),
    'https://user.github.io/menav/assets/preview_dark.png'
  );
  assert.equal(
    resolveOgImageUrl('assets/preview_dark.png', 'https://user.github.io/menav/'),
    'https://user.github.io/menav/assets/preview_dark.png'
  );
  assert.equal(
    resolveOgImageUrl('assets/preview_dark.png', 'https://user.github.io/menav/?from=share#top'),
    'https://user.github.io/menav/assets/preview_dark.png'
  );
  assert.equal(resolveOgImageUrl('assets/preview_dark.png', ''), '');
  assert.equal(resolveOgImageUrl('assets/preview_dark.png', 'ftp://example.com/'), '');
  assert.equal(resolveOgImageUrl('assets/preview_dark.png', 'not-a-url'), '');
});

test('canonical URL：只接受有效 http/https 完整地址', () => {
  assert.equal(resolveCanonicalUrl('https://example.com/menav/'), 'https://example.com/menav/');
  assert.equal(resolveCanonicalUrl(' https://example.com/ '), 'https://example.com/');
  assert.equal(resolveCanonicalUrl('https://'), '');
  assert.equal(resolveCanonicalUrl('javascript:alert(1)'), '');
  assert.equal(resolveCanonicalUrl(''), '');
});

test('分享图元信息：静态模式校验本地文件存在，快照模式只看快照资产', () => {
  const present = () => true;
  const missing = () => false;

  assert.equal(
    resolveOgImageMeta(
      { url: 'https://nav.example.com', og: { image: 'assets/share.png' } },
      { fileExists: present }
    ),
    'https://nav.example.com/assets/share.png'
  );
  assert.equal(
    resolveOgImageMeta(
      { url: 'https://nav.example.com', og: { image: 'assets/share.png' } },
      { fileExists: missing }
    ),
    ''
  );
  assert.equal(
    resolveOgImageMeta({ url: 'https://nav.example.com' }, { fileExists: present }),
    `https://nav.example.com/${DEFAULT_OG_IMAGE_PATH}`
  );
  assert.equal(resolveOgImageMeta({ url: 'https://nav.example.com' }, { fileExists: missing }), '');
  assert.equal(
    resolveOgImageMeta(
      { url: 'https://nav.example.com', og: { url: 'https://cdn.example.com/sub/' } },
      { fileExists: present }
    ),
    `https://cdn.example.com/sub/${DEFAULT_OG_IMAGE_PATH}`
  );
  assert.equal(resolveOgImageMeta({}, { fileExists: present }), '');
  assert.equal(
    resolveOgImageMeta(
      { og: { image: 'https://cdn.example.com/share.png' } },
      { fileExists: missing }
    ),
    'https://cdn.example.com/share.png'
  );

  // 快照构建不能借用仓库本地文件，只看快照自身资产
  let localFileChecks = 0;
  assert.equal(
    resolveOgImageMeta(
      { url: 'https://nav.example.com', og: { image: 'assets/share.png' } },
      {
        isSnapshot: true,
        snapshotAssets: {},
        fileExists: () => {
          localFileChecks += 1;
          return true;
        },
      }
    ),
    ''
  );
  assert.equal(localFileChecks, 0);
  assert.equal(
    resolveOgImageMeta(
      { url: 'https://nav.example.com', og: { image: 'assets/share.png' } },
      { isSnapshot: true, snapshotAssets: { 'assets/share.png': 'AAAA' } }
    ),
    'https://nav.example.com/assets/share.png'
  );
  assert.equal(
    resolveOgImageMeta(
      { url: 'https://nav.example.com' },
      { isSnapshot: true, snapshotAssets: { [DEFAULT_OG_IMAGE_PATH]: 'AAAA' } }
    ),
    `https://nav.example.com/${DEFAULT_OG_IMAGE_PATH}`
  );
});

test('静态构建：复制自定义分享图与默认分享图，缺失时布局会省略标签', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-og-assets-'));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'custom.png'), 'custom');
  fs.writeFileSync(path.join(dir, 'assets', 'preview_dark.png'), 'default');

  try {
    withCwd(dir, () => {
      const log = createLogger();
      prepareIconAssets({ site: { og: { image: 'assets/custom.png' } } }, log);
      assert.equal(
        fs.readFileSync(path.join(dir, 'public', 'assets', 'custom.png'), 'utf8'),
        'custom'
      );
      assert.equal(fs.existsSync(path.join(dir, 'public', 'assets', 'preview_dark.png')), false);

      prepareIconAssets({ site: {} }, log);
      assert.equal(
        fs.readFileSync(path.join(dir, 'public', 'assets', 'preview_dark.png'), 'utf8'),
        'default'
      );
      assert.deepEqual(log.warnings, []);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('快照构建：不复制本地默认分享图，不覆盖快照资产', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-og-snapshot-'));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'preview_dark.png'), 'local-default');

  try {
    withCwd(dir, () => {
      const log = createLogger();
      prepareIconAssets(
        {
          site: {},
          snapshot: { assets: { 'assets/snapshot-share.png': 'c25hcA==' } },
        },
        log
      );
      assert.equal(
        fs.readFileSync(path.join(dir, 'public', 'assets', 'snapshot-share.png'), 'utf8'),
        'snap'
      );
      assert.equal(fs.existsSync(path.join(dir, 'public', 'assets', 'preview_dark.png')), false);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('种子导入：默认图与自定义分享图写入快照资产，缺失时跳过', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-og-seed-'));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets', 'preview_dark.png'), 'default');
  fs.writeFileSync(path.join(dir, 'assets', 'custom.png'), 'custom');

  try {
    withCwd(dir, () => {
      const base = { navigation: [], pages: {} };

      const defaultSeed = createSeed({ site: { favicon: '', logo: null }, ...base });
      const defaultAssets = JSON.parse(defaultSeed.settings.assets);
      assert.ok(defaultAssets[DEFAULT_OG_IMAGE_PATH]);

      const customSeed = createSeed({
        site: { og: { image: 'assets/custom.png' } },
        ...base,
      });
      const customAssets = JSON.parse(customSeed.settings.assets);
      assert.ok(customAssets['assets/custom.png']);
      assert.equal(customAssets[DEFAULT_OG_IMAGE_PATH], undefined);

      const remoteSeed = createSeed({
        site: { og: { image: 'https://cdn.example.com/share.png' } },
        ...base,
      });
      assert.deepEqual(JSON.parse(remoteSeed.settings.assets), {});
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('种子导入：缺少默认分享图时不报错也不写入资产', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-og-seed-missing-'));
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });

  try {
    withCwd(dir, () => {
      const seed = createSeed({ site: { favicon: '', logo: null }, navigation: [], pages: {} });
      assert.deepEqual(JSON.parse(seed.settings.assets), {});
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('默认布局：分享图标签按解析结果显示，缺图时降级 twitter:card', () => {
  const layout = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'layouts', 'DefaultLayout.astro'),
    'utf8'
  );

  assert.ok(layout.includes('const canonicalUrl = resolveCanonicalUrl(site.og?.url || site.url);'));
  assert.ok(layout.includes('const ogImage = resolveOgImageMeta(site, {'));
  assert.ok(layout.includes("const twitterCard = ogImage ? 'summary_large_image' : 'summary';"));
  assert.ok(layout.includes('{ogImage && <meta property="og:image" content={ogImage} />}'));
  assert.ok(layout.includes('{ogImage && <meta name="twitter:image" content={ogImage} />}'));
  assert.ok(layout.includes('<meta name="twitter:card" content={twitterCard} />'));
});
