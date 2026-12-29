const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('js-yaml');

const { exportSnapshotToYaml } = require('../scripts/backend-export-yaml.ts');

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-export-yaml-'));
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(repoRoot, { recursive: true });
  return { root, repoRoot, outDir: path.join(root, 'out') };
}

function sampleSnapshot() {
  return {
    settings: {
      site: JSON.stringify({
        title: '站点',
        theme: { mode: 'light' },
        favicon: 'assets/logo.png',
      }),
      assets: JSON.stringify({
        'assets/logo.png': Buffer.from('logo-bytes').toString('base64'),
      }),
    },
    pages: [
      {
        id: 'home',
        label: '首页',
        hidden: true,
        navigation: { icon: 'fas fa-home' },
        metadata: { title: '首页标题' },
        categories: [
          {
            label: '分类',
            foldable: false,
            kind: 'subcategories',
            metadata: { icon: 'fas fa-star' },
            sites: [
              {
                name: '站点A',
                url: 'https://a.example',
                description: '说明',
                icon: 'fas fa-link',
                faviconUrl: 'https://a.example/favicon.ico',
                external: false,
                kind: 'sites',
                metadata: { style: 'repo', forceIconMode: 'manual' },
              },
              {
                name: '条目',
                url: 'https://b.example',
                external: true,
                kind: 'items',
                metadata: {},
              },
            ],
            categories: [
              {
                label: '分组',
                kind: 'groups',
                metadata: {},
                sites: [
                  {
                    name: '站点C',
                    url: 'https://c.example',
                    external: true,
                    kind: 'sites',
                    metadata: {},
                  },
                ],
                categories: [],
              },
            ],
          },
        ],
      },
      {
        id: 'about',
        label: '关于',
        template: 'content',
        metadata: { content: { markdown: '# 正文' } },
        navigation: {},
        categories: [],
      },
    ],
  };
}

test('backend:export-yaml 还原 site.yml、pages YAML 与图片资源', () => {
  const { root, repoRoot, outDir } = tempRoot();
  const result = exportSnapshotToYaml(sampleSnapshot(), outDir, repoRoot);
  assert.deepEqual(result.files, ['site.yml', 'pages/home.yml', 'pages/about.yml']);
  assert.deepEqual(result.assets, ['assets/logo.png']);

  const site = yaml.load(fs.readFileSync(path.join(outDir, 'site.yml'), 'utf8'));
  assert.equal(site.title, '站点');
  assert.deepEqual(site.theme, { mode: 'light' });
  assert.equal(site.favicon, 'assets/logo.png');
  assert.deepEqual(site.navigation, [
    { icon: 'fas fa-home', name: '首页', id: 'home', hidden: true },
    { name: '关于', id: 'about' },
  ]);

  const home = yaml.load(fs.readFileSync(path.join(outDir, 'pages', 'home.yml'), 'utf8'));
  assert.equal(home.title, '首页标题');
  const category = home.categories[0];
  assert.equal(category.name, '分类');
  assert.equal(category.foldable, false);
  assert.equal(category.icon, 'fas fa-star');
  assert.equal(category.kind, undefined);
  assert.equal(category.sites.length, 1);
  assert.equal(category.sites[0].name, '站点A');
  assert.equal(category.sites[0].external, false);
  assert.equal(category.sites[0].style, 'repo');
  assert.equal(category.sites[0].forceIconMode, 'manual');
  assert.equal(category.items[0].name, '条目');
  assert.equal(category.groups[0].name, '分组');
  assert.equal(category.groups[0].sites[0].name, '站点C');

  const about = yaml.load(fs.readFileSync(path.join(outDir, 'pages', 'about.yml'), 'utf8'));
  assert.equal(about.template, 'content');
  assert.equal(about.content.markdown, '# 正文');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'assets', 'logo.png'), 'utf8'), 'logo-bytes');
  assert.equal(fs.existsSync(path.join(root, 'evil.png')), false);
});

test('backend:export-yaml 拒绝无效页面 id 并跳过仓库外资源路径', () => {
  const { root, repoRoot, outDir } = tempRoot();
  const invalid = sampleSnapshot();
  invalid.pages[0].id = '../evil';
  assert.throws(() => exportSnapshotToYaml(invalid, outDir, repoRoot), /页面 id 无效/);

  const duplicated = sampleSnapshot();
  duplicated.pages[1].id = 'home';
  assert.throws(() => exportSnapshotToYaml(duplicated, outDir, repoRoot), /重复页面 id/);

  const traversal = sampleSnapshot();
  traversal.settings.assets = JSON.stringify({
    '../evil.png': Buffer.from('x').toString('base64'),
  });
  const result = exportSnapshotToYaml(traversal, outDir, repoRoot);
  assert.deepEqual(result.assets, []);
  assert.equal(fs.existsSync(path.join(root, 'evil.png')), false);

  const empty = sampleSnapshot();
  empty.pages = [];
  assert.throws(() => exportSnapshotToYaml(empty, outDir, repoRoot), /没有页面/);
});
