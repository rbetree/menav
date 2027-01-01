const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { parseBookmarks } = require('../src/lib/bookmarks/parser.ts');
const { normalizeBookmarkCategories } = require('../src/lib/bookmarks/import-rules.ts');
const { generateBookmarksYaml } = require('../src/lib/bookmarks/serializer.ts');
const { upsertBookmarksNavInSiteYml } = require('../src/lib/bookmarks/writer.ts');
const {
  ensureUserConfigInitialized,
  ensureUserSiteYmlExists,
} = require('../src/lib/config/init.ts');

function stripYamlComments(yamlText) {
  return yamlText
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
    .trim();
}

test('parseBookmarks：解析书签栏、根目录书签与图标映射', () => {
  const html = `
<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><A HREF="https://github.com/">GitHub</A>
    <DT><H3>工具</H3>
    <DL><p>
      <DT><A HREF="https://www.google.com/">Google</A>
    </DL><p>
  </DL><p>
</DL><p>
`;

  const bookmarks = parseBookmarks(html);
  assert.ok(bookmarks);
  assert.ok(Array.isArray(bookmarks.categories));
  assert.ok(bookmarks.categories.length >= 2);

  // 根目录书签应该插入到首位
  assert.equal(bookmarks.categories[0].name, '根目录书签');
  assert.ok(Array.isArray(bookmarks.categories[0].sites));
  assert.equal(bookmarks.categories[0].sites[0].name, 'GitHub');
  assert.equal(bookmarks.categories[0].sites[0].icon, 'fab fa-github');

  const tools = bookmarks.categories.find((c) => c.name === '工具');
  assert.ok(tools, '应解析出“工具”分类');
  assert.ok(Array.isArray(tools.sites));
  assert.equal(tools.sites[0].name, 'Google');
});

test('parseBookmarks：解码 HTML 实体（&amp;/&#39; 等）并正确写入名称与 URL', () => {
  const html = `
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><A HREF="https://example.com/?a=1&amp;b=2">Tom &amp; Jerry</A>
    <DT><A HREF="https://example.com/it&#39;s">It&#x27;s Site</A>
    <DT><H3>工具 &amp; 资料</H3>
    <DL><p>
      <DT><A HREF="https://docs.example.com/">Docs</A>
    </DL><p>
  </DL><p>
</DL><p>
`;

  const bookmarks = parseBookmarks(html);

  const root = bookmarks.categories.find((c) => c.name === '根目录书签');
  assert.ok(root, '应解析出根目录书签分类');
  assert.equal(root.sites[0].url, 'https://example.com/?a=1&b=2');
  assert.equal(root.sites[0].name, 'Tom & Jerry');
  assert.equal(root.sites[1].url, "https://example.com/it's");
  assert.equal(root.sites[1].name, "It's Site");

  const tools = bookmarks.categories.find((c) => c.name === '工具 & 资料');
  assert.ok(tools, '文件夹名中的实体应解码');
  assert.equal(tools.sites[0].name, 'Docs');
});

test('parseBookmarks：无书签栏时顶层散落链接归入根目录书签，不重复抓取子文件夹链接', () => {
  const html = `
<DL><p>
  <DT><A HREF="https://example.com/top-a">顶层 A</A>
  <DT><A HREF="https://example.com/top-b">顶层 B</A>
  <DT><H3>文件夹</H3>
  <DL><p>
    <DT><A HREF="https://example.com/inner">文件夹内</A>
  </DL><p>
</DL><p>
`;
  const bookmarks = parseBookmarks(html);
  assert.equal(bookmarks.categories[0].name, '根目录书签');
  assert.deepEqual(
    bookmarks.categories[0].sites.map((site) => site.name),
    ['顶层 A', '顶层 B']
  );
  const folder = bookmarks.categories.find((c) => c.name === '文件夹');
  assert.ok(folder, '应解析出文件夹分类');
  assert.deepEqual(
    folder.sites.map((site) => site.name),
    ['文件夹内']
  );
  const names = bookmarks.categories.flatMap((c) => (c.sites || []).map((s) => s.name));
  assert.equal(new Set(names).size, names.length, '根级与文件夹内链接不应重复');
});

test('parseBookmarks：带书签栏时根级书签与文件夹内书签都保留（对照）', () => {
  const html = `
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><A HREF="https://example.com/bar-root">书签栏根链接</A>
    <DT><H3>文件夹</H3>
    <DL><p>
      <DT><A HREF="https://example.com/bar-inner">书签栏文件夹链接</A>
    </DL><p>
  </DL><p>
</DL><p>
`;
  const bookmarks = parseBookmarks(html);
  assert.equal(bookmarks.categories[0].name, '根目录书签');
  assert.deepEqual(
    bookmarks.categories[0].sites.map((site) => site.name),
    ['书签栏根链接']
  );
  const folder = bookmarks.categories.find((c) => c.name === '文件夹');
  assert.deepEqual(
    folder.sites.map((site) => site.name),
    ['书签栏文件夹链接']
  );
});

test('parseBookmarks：空 HREF 与空白 HREF 进入规范化无效项并计入 skipped', () => {
  const html = `
<DL><p>
  <DT><H3>空地址对照</H3>
  <DL><p>
    <DT><A HREF="https://example.com/ok">有效链接</A>
    <DT><A HREF="">空地址链接</A>
    <DT><A HREF="   ">空白地址链接</A>
  </DL><p>
</DL><p>
`;
  const parsed = parseBookmarks(html);
  const normalized = normalizeBookmarkCategories(parsed.categories);
  assert.equal(normalized.valid, 1);
  assert.equal(normalized.skipped, 2);
  assert.deepEqual(normalized.invalid.map((item) => item.reason).sort(), [
    'empty-url',
    'empty-url',
  ]);
  assert.deepEqual(normalized.invalid.map((item) => item.name).sort(), [
    '空地址链接',
    '空白地址链接',
  ]);
});

test('parseBookmarks：兼容标签大小写、单/双引号与属性顺序，实体仍解码', () => {
  const html = `
<dl><p>
  <dt><h3>格式边界</h3>
  <dl><p>
    <DT><A HREF="https://example.com/upper">大写双引号</A>
    <dt><a href="https://example.com/lower">小写双引号</a>
    <DT><A TARGET="_blank" HREF='https://example.com/single'>单引号且属性在前</A>
    <DT><A ADD_DATE="1735600000" HREF="https://example.com/amp?a=1&amp;b=2">实体编码</A>
    <DT><A HREF='https://example.com/space'>单引号空格</A>
  </dl><p>
</dl><p>
`;
  const bookmarks = parseBookmarks(html);
  assert.equal(bookmarks.categories[0].name, '格式边界');
  const sites = bookmarks.categories[0].sites;
  assert.deepEqual(
    sites.map((site) => site.name),
    ['大写双引号', '小写双引号', '单引号且属性在前', '实体编码', '单引号空格']
  );
  assert.equal(sites[3].url, 'https://example.com/amp?a=1&b=2');
});

test('parseBookmarks：无书签栏嵌套仍保留四层截断计数且不重复', () => {
  const html = `
<DL><p>
  <DT><A HREF="https://example.com/root">根链接</A>
  <DT><H3>L1</H3>
  <DL><p>
    <DT><A HREF="https://example.com/l1">L1 链接</A>
    <DT><H3>L2</H3>
    <DL><p>
      <DT><H3>L3</H3>
      <DL><p>
        <DT><H3>L4</H3>
        <DL><p>
          <DT><A HREF="https://example.com/l4">L4 链接</A>
          <DT><H3>L5</H3>
          <DL><p>
            <DT><A HREF="https://example.com/l5">L5 链接</A>
          </DL><p>
        </DL><p>
      </DL><p>
    </DL><p>
  </DL><p>
</DL><p>
`;
  const parsed = parseBookmarks(html);
  assert.equal(parsed.truncated, 1);
  const normalized = normalizeBookmarkCategories(parsed.categories);
  assert.equal(normalized.valid, 3);
  assert.equal(normalized.skipped, 0);
  const names = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      for (const site of node.sites || []) names.push(site.name);
      walk(node.subcategories);
      walk(node.groups);
      walk(node.subgroups);
    }
  };
  walk(parsed.categories);
  assert.equal(new Set(names).size, names.length, '各级链接不应重复');
  assert.ok(!JSON.stringify(parsed).includes('L5 链接'), '超过四层的内容应被截断');
});

test('书签导入 CLI：无书签栏顶层链接与空 HREF 的计数与写入结果', () => {
  const dir = createTempRepo();
  try {
    writeUserConfig(dir);
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><A HREF="https://example.com/root">顶层根链接</A>
  <DT><A HREF="">空地址</A>
  <DT><H3>文件夹</H3>
  <DL><p>
    <DT><A HREF="https://example.com/inner">文件夹内链接</A>
  </DL><p>
</DL><p>
`;
    writeInput(dir, 'export.html', html);
    const run = runCli(dir);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const result = readResultFile(dir, DEFAULT_RESULT_FILE);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(result.counts, { valid: 2, skipped: 1, truncated: 0 });
    const generated = fs.readFileSync(path.join(dir, 'config/user/pages/bookmarks.yml'), 'utf8');
    assert.ok(generated.includes('根目录书签'), '无书签栏时顶层链接应归入根目录书签');
    assert.ok(generated.includes('https://example.com/root'));
    assert.ok(generated.includes('https://example.com/inner'));
    assert.equal(generated.includes('空地址'), false, '空 HREF 不应写入配置');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('page-data：subgroups（第4层）应保留给 Astro 页面渲染', () => {
  const { prepareTestPageData } = require('./helpers/site-model.ts');
  const config = {
    site: { title: 'Test Site', description: '', author: '', favicon: '', logo_text: 'Test' },
    profile: { title: 'PROFILE_TITLE', subtitle: 'PROFILE_SUBTITLE' },
    social: [],
    navigation: [{ id: 'bookmarks', name: '书签', icon: 'fas fa-bookmark' }],
    bookmarks: {
      title: '我的书签',
      subtitle: '测试 subgroups 渲染',
      template: 'bookmarks',
      icons: { mode: 'manual' },
      categories: [
        {
          name: '技术',
          icon: 'fas fa-code',
          subcategories: [
            {
              name: '前端',
              icon: 'fas fa-laptop-code',
              groups: [
                {
                  name: '框架',
                  icon: 'fas fa-cubes',
                  subgroups: [
                    {
                      name: 'React生态',
                      icon: 'fab fa-react',
                      sites: [
                        {
                          name: 'React',
                          url: 'https://reactjs.org/',
                          icon: 'fab fa-react',
                          description: 'React官方',
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const page = prepareTestPageData('bookmarks', config).data;
  const subgroup = page.categories[0].subcategories[0].groups[0].subgroups[0];

  assert.equal(subgroup.name, 'React生态');
  assert.equal(subgroup.sites[0].name, 'React');
});

test('generateBookmarksYaml：生成 YAML 且可被解析', () => {
  const bookmarks = {
    categories: [
      {
        name: '示例分类',
        icon: 'fas fa-folder',
        sites: [
          { name: 'Example', url: 'https://example.com', icon: 'fas fa-link', description: '' },
        ],
      },
    ],
  };

  const yamlText = generateBookmarksYaml(bookmarks);
  assert.ok(typeof yamlText === 'string');
  assert.ok(yamlText.includes('# 自动生成的书签配置文件'));
  assert.ok(yamlText.includes('categories:'));

  const yaml = require('js-yaml');
  const parsed = yaml.load(stripYamlComments(yamlText));
  assert.equal(parsed.title, '我的书签');
  assert.ok(Array.isArray(parsed.categories));
  assert.equal(parsed.categories[0].name, '示例分类');
});

test('upsertBookmarksNavInSiteYml：无 navigation 时追加并幂等', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-test-'));
  const filePath = path.join(tmp, 'site.yml');

  fs.writeFileSync(filePath, `title: Test Site\n`, 'utf8');

  const r1 = upsertBookmarksNavInSiteYml(filePath);
  assert.equal(r1.updated, true);

  const updated1 = fs.readFileSync(filePath, 'utf8');
  assert.ok(updated1.includes('navigation:'));
  assert.ok(updated1.includes('- name: 书签'));
  assert.ok(updated1.includes('id: bookmarks'));

  const r2 = upsertBookmarksNavInSiteYml(filePath);
  assert.equal(r2.updated, false);
  assert.equal(r2.reason, 'already_present');
});

test('upsertBookmarksNavInSiteYml：已有 navigation 时插入并保留注释与缩进', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-test-'));
  const filePath = path.join(tmp, 'site.yml');

  fs.writeFileSync(
    filePath,
    [
      '# 顶部注释',
      'title: Test Site',
      'navigation:',
      '  # 常用页面',
      '  - name: 首页',
      '    icon: fas fa-home',
      '    id: common',
      'theme:',
      '  mode: system',
      '',
    ].join('\n'),
    'utf8'
  );

  const result = upsertBookmarksNavInSiteYml(filePath);
  assert.equal(result.updated, true);
  assert.equal(result.reason, 'updated_navigation_block');

  const updated = fs.readFileSync(filePath, 'utf8');
  assert.ok(updated.includes('# 顶部注释'));
  assert.ok(updated.includes('  # 常用页面'));
  assert.match(
    updated,
    /navigation:\n  # 常用页面\n  - name: 首页[\s\S]*?  - name: 书签\n    icon: fas fa-bookmark\n    id: bookmarks\ntheme:/
  );
});

test('upsertBookmarksNavInSiteYml：已有 bookmarks 时不重复写入', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-test-'));
  const filePath = path.join(tmp, 'site.yml');

  fs.writeFileSync(
    filePath,
    ['title: Test Site', 'navigation:', '  - name: 书签', '    id: bookmarks', ''].join('\n'),
    'utf8'
  );

  const result = upsertBookmarksNavInSiteYml(filePath);
  assert.equal(result.updated, false);
  assert.equal(result.reason, 'already_present');
  assert.equal((fs.readFileSync(filePath, 'utf8').match(/id: bookmarks/g) || []).length, 1);
});

test('upsertBookmarksNavInSiteYml：navigation 非数组时返回诊断且不改文件', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-test-'));
  const filePath = path.join(tmp, 'site.yml');
  const original = ['title: Test Site', 'navigation:', '  enabled: true', ''].join('\n');
  fs.writeFileSync(filePath, original, 'utf8');

  const result = upsertBookmarksNavInSiteYml(filePath);
  assert.equal(result.updated, false);
  assert.equal(result.reason, 'navigation_not_array');
  assert.equal(fs.readFileSync(filePath, 'utf8'), original);
});

test('ensureUserConfigInitialized/ensureUserSiteYmlExists：可在空目录初始化用户配置', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-test-'));
  const originalCwd = process.cwd();
  process.chdir(tmp);

  try {
    fs.mkdirSync('config/_default/pages', { recursive: true });
    fs.writeFileSync(
      'config/_default/site.yml',
      ['title: Default', 'navigation:', '  - name: 常用', '    id: common', ''].join('\n'),
      'utf8'
    );
    fs.writeFileSync('config/_default/pages/common.yml', 'categories: []\n', 'utf8');

    const init = ensureUserConfigInitialized();
    assert.equal(init.initialized, true);
    assert.ok(fs.existsSync('config/user/site.yml'));
    assert.ok(fs.existsSync('config/user/pages/common.yml'));

    // 若 site.yml 已存在，应直接返回 true
    assert.equal(ensureUserSiteYmlExists(), true);
  } finally {
    process.chdir(originalCwd);
  }
});

test('parseBookmarks：超过 4 层嵌套被截断并保留前 4 层', () => {
  const html = `
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><H3>L1</H3>
    <DL><p>
      <DT><H3>L2</H3>
      <DL><p>
        <DT><H3>L3</H3>
        <DL><p>
          <DT><H3>L4</H3>
          <DL><p>
            <DT><A HREF="https://deep.example.com/">Deep</A>
            <DT><H3>L5</H3>
            <DL><p>
              <DT><A HREF="https://deeper.example.com/">Deeper</A>
            </DL><p>
          </DL><p>
        </DL><p>
      </DL><p>
    </DL><p>
  </DL><p>
</DL><p>
`;
  const bookmarks = parseBookmarks(html);
  const l1 = bookmarks.categories.find((c) => c.name === 'L1');
  assert.ok(l1, 'L1 应保留');
  const l2 = l1.subcategories.find((c) => c.name === 'L2');
  assert.ok(l2, 'L2 应保留');
  const l3 = l2.groups.find((c) => c.name === 'L3');
  assert.ok(l3, 'L3 应保留');
  const l4 = l3.subgroups.find((c) => c.name === 'L4');
  assert.ok(l4, 'L4 应保留');
  assert.ok(
    l4.sites.some((s) => s.name === 'Deep'),
    'L4 直接书签应保留'
  );
  assert.ok(!l4.subgroups || l4.subgroups.length === 0, 'L5 应被截断');
  assert.ok(!JSON.stringify(bookmarks).includes('Deeper'), 'L5 内容不应被解析');
});

test('parseBookmarks：嵌套文件夹内书签 URL 与名称解码实体', () => {
  const html = `
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><H3>工具</H3>
    <DL><p>
      <DT><A HREF="https://example.com/?q=a&amp;b=1">R&amp;D</A>
      <DT><A HREF="https://example.com/it&#39;s">It&#x27;s</A>
    </DL><p>
  </DL><p>
</DL><p>
`;
  const bookmarks = parseBookmarks(html);
  const tools = bookmarks.categories.find((c) => c.name === '工具');
  assert.ok(tools, '应解析出“工具”分类');
  assert.equal(tools.sites[0].url, 'https://example.com/?q=a&b=1');
  assert.equal(tools.sites[0].name, 'R&D');
  assert.equal(tools.sites[1].url, "https://example.com/it's");
  assert.equal(tools.sites[1].name, "It's");
});

test('inferBookmarkIcon：子域专属图标优先于父域（长度降序）', () => {
  const { inferBookmarkIcon } = require('../src/lib/bookmarks/icons.ts');
  assert.equal(inferBookmarkIcon('https://drive.google.com/'), 'fab fa-google-drive');
  assert.equal(inferBookmarkIcon('https://docs.google.com/'), 'fas fa-file-alt');
  assert.equal(inferBookmarkIcon('https://www.google.com/'), 'fab fa-google');
  assert.equal(inferBookmarkIcon('https://github.com/'), 'fab fa-github');
  assert.equal(inferBookmarkIcon('https://unknown-example.com/'), 'fas fa-link');
});

test('upsertBookmarksNavInSiteYml：flow 风格 navigation（含换行）返回诊断且不改文件', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-flow-test-'));
  const filePath = path.join(tmp, 'site.yml');
  const cases = ['title: T\nnavigation: []\n', 'title: T\nnavigation:\n  [{name: a, id: a}]\n'];
  try {
    for (const content of cases) {
      fs.writeFileSync(filePath, content, 'utf8');
      const result = upsertBookmarksNavInSiteYml(filePath);
      assert.equal(result.updated, false);
      assert.equal(result.reason, 'flow_navigation_not_supported');
      assert.equal(fs.readFileSync(filePath, 'utf8'), content, 'flow 写法下文件应保持不变');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const registerScript = path.join(repoRoot, 'scripts', 'register-ts.cjs');
const processorScript = path.join(repoRoot, 'src', 'bookmark-processor.ts');
const preflightScript = path.join(repoRoot, 'scripts', 'bookmark-import-preflight.cjs');
const consumeScript = path.join(repoRoot, 'scripts', 'bookmark-import-consume.cjs');
const { runBookmarkImport } = require('../src/lib/bookmarks/import-runner.ts');
const {
  DEFAULT_RESULT_FILE,
  readResultFile,
  validateResultForConsume,
} = require('../src/lib/bookmarks/result.cjs');

const VALID_BOOKMARK_HTML = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><H3>工具</H3>
    <DL><p>
      <DT><A HREF="https://private.example.invalid/secret-token">私密标题XYZ</A>
    </DL><p>
  </DL><p>
</DL><p>
`;

function createTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'menav-import-test-'));
}

function writeUserConfig(dir, siteYmlContent) {
  fs.mkdirSync(path.join(dir, 'config/user/pages'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'config/user/site.yml'),
    siteYmlContent ??
      'title: Test Site\nnavigation:\n  - name: 书签\n    icon: fas fa-bookmark\n    id: bookmarks\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'config/user/pages/bookmarks.yml'),
    'title: 旧书签\ntemplate: bookmarks\ncategories: []\n',
    'utf8'
  );
}

function writeInput(dir, name, content) {
  const absPath = path.join(dir, 'bookmarks', ...name.split('/'));
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');
}

function snapshotFiles(dir) {
  const map = {};
  if (!fs.existsSync(dir)) return map;
  const walk = (current, prefix) => {
    for (const entry of fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(absPath, rel);
      else if (entry.isFile()) map[rel] = fs.readFileSync(absPath, 'utf8');
    }
  };
  walk(dir, '');
  return map;
}

function runCli(dir, env = {}) {
  return spawnSync(process.execPath, ['-r', registerScript, processorScript], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, MENAV_BOOKMARKS_DETERMINISTIC: '1', ...env },
  });
}

function runPreflight(dir, env = {}) {
  return spawnSync(process.execPath, [preflightScript], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function runGit(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} 失败：${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function createGitRepoWithRemote() {
  const base = createTempRepo();
  const remote = path.join(base, 'remote.git');
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  runGit(base, ['init', '--bare', remote]);
  runGit(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  runGit(work, ['init', '-b', 'main']);
  runGit(work, ['config', 'user.name', 'Test']);
  runGit(work, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(work, '.gitignore'), 'dev/\n', 'utf8');
  writeUserConfig(work);
  writeInput(work, 'export.html', VALID_BOOKMARK_HTML);
  runGit(work, ['add', '-A']);
  runGit(work, ['commit', '-m', 'init']);
  runGit(work, ['remote', 'add', 'origin', remote]);
  runGit(work, ['push', '-u', 'origin', 'main']);
  return { base, remote, work };
}

test('书签导入：空白、空 DL 或无有效链接时失败并保持旧 YAML、导航与输入不变', () => {
  const cases = [
    { name: '空白.html', content: '   \n\t\n' },
    {
      name: '空DL.html',
      content:
        '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>\n  <DL><p>\n  </DL><p>\n</DL><p>\n',
    },
    {
      name: '无效链接.html',
      content:
        '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>\n  <DL><p>\n    <DT><A HREF="   ">   </A>\n  </DL><p>\n</DL><p>\n',
    },
  ];

  for (const item of cases) {
    const dir = createTempRepo();
    try {
      writeUserConfig(dir);
      writeInput(dir, item.name, item.content);
      const configBefore = snapshotFiles(path.join(dir, 'config'));

      const run = runCli(dir);
      assert.equal(run.status, 1, `${item.name}: ${run.stderr || run.stdout}`);

      const result = readResultFile(dir, DEFAULT_RESULT_FILE);
      assert.equal(result.status, 'failed', item.name);
      assert.equal(result.diagnostics[0].code, 'no_valid_links', item.name);
      assert.equal(result.input.file, `bookmarks/${item.name}`);
      assert.deepEqual(snapshotFiles(path.join(dir, 'config')), configBefore, item.name);
      assert.equal(
        fs.readFileSync(path.join(dir, 'bookmarks', item.name), 'utf8'),
        item.content,
        `${item.name} 输入应保持原状`
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('书签导入：序列化错误失败且不写入任何文件', () => {
  const dir = createTempRepo();
  try {
    writeUserConfig(dir);
    writeInput(dir, 'export.html', VALID_BOOKMARK_HTML);
    const configBefore = snapshotFiles(path.join(dir, 'config'));

    const outcome = runBookmarkImport({
      rootDir: dir,
      hooks: {
        serialize: () => {
          throw new Error('dump failed');
        },
      },
    });
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.result.status, 'failed');
    assert.equal(outcome.result.diagnostics[0].code, 'serialize_failed');
    assert.deepEqual(snapshotFiles(path.join(dir, 'config')), configBefore);
    assert.equal(
      fs.readFileSync(path.join(dir, 'bookmarks/export.html'), 'utf8'),
      VALID_BOOKMARK_HTML
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const initDir = createTempRepo();
  try {
    fs.cpSync(path.join(repoRoot, 'config/_default'), path.join(initDir, 'config/_default'), {
      recursive: true,
    });
    writeInput(initDir, 'export.html', VALID_BOOKMARK_HTML);
    const defaultBefore = snapshotFiles(path.join(initDir, 'config/_default'));

    const outcome = runBookmarkImport({ rootDir: initDir, hooks: { serialize: () => null } });
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.result.status, 'failed');
    assert.equal(outcome.result.diagnostics[0].code, 'serialize_failed');
    assert.equal(fs.existsSync(path.join(initDir, 'config/user')), false);
    assert.deepEqual(snapshotFiles(path.join(initDir, 'config/_default')), defaultBefore);
  } finally {
    fs.rmSync(initDir, { recursive: true, force: true });
  }
});

test('书签导入：导航为内联写法时失败并给出人工修复步骤', () => {
  const dir = createTempRepo();
  try {
    writeUserConfig(dir, 'title: Test Site\nnavigation: []\n');
    writeInput(dir, 'export.html', VALID_BOOKMARK_HTML);
    const configBefore = snapshotFiles(path.join(dir, 'config'));

    const outcome = runBookmarkImport({ rootDir: dir });
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.result.status, 'failed');
    const diagnostic = outcome.result.diagnostics.find(
      (item) => item.code === 'navigation_flow_not_supported'
    );
    assert.ok(diagnostic, '应给出 navigation flow 诊断');
    assert.ok(Array.isArray(diagnostic.steps) && diagnostic.steps.length > 0);
    assert.ok(diagnostic.steps.some((step) => step.includes('id: bookmarks')));
    assert.deepEqual(snapshotFiles(path.join(dir, 'config')), configBefore);
    assert.equal(fs.existsSync(path.join(dir, 'bookmarks/export.html')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('书签导入：写入失败时回滚已写文件并清理新建目录', () => {
  const dir = createTempRepo();
  try {
    writeUserConfig(dir, 'title: Test Site\nnavigation:\n  - name: 首页\n    id: home\n');
    writeInput(dir, 'export.html', VALID_BOOKMARK_HTML);
    const configBefore = snapshotFiles(path.join(dir, 'config'));

    let writeCalls = 0;
    const outcome = runBookmarkImport({
      rootDir: dir,
      hooks: {
        writeFile: (filePath, content) => {
          writeCalls += 1;
          if (writeCalls === 2) throw new Error('disk full');
          fs.writeFileSync(filePath, content);
        },
      },
    });
    assert.equal(writeCalls, 2, '应尝试写入书签页与导航两个文件');
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.result.status, 'failed');
    assert.equal(outcome.result.diagnostics[0].code, 'apply_failed');
    assert.deepEqual(snapshotFiles(path.join(dir, 'config')), configBefore);
    assert.equal(
      fs.readFileSync(path.join(dir, 'bookmarks/export.html'), 'utf8'),
      VALID_BOOKMARK_HTML
    );
    assert.deepEqual(fs.readdirSync(path.join(dir, 'config/user/pages')), ['bookmarks.yml']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const initDir = createTempRepo();
  try {
    fs.cpSync(path.join(repoRoot, 'config/_default'), path.join(initDir, 'config/_default'), {
      recursive: true,
    });
    writeInput(initDir, 'export.html', VALID_BOOKMARK_HTML);
    const defaultBefore = snapshotFiles(path.join(initDir, 'config/_default'));

    let initCalls = 0;
    const outcome = runBookmarkImport({
      rootDir: initDir,
      hooks: {
        writeFile: (filePath, content) => {
          initCalls += 1;
          if (initCalls === 2) throw new Error('disk full');
          fs.writeFileSync(filePath, content);
        },
      },
    });
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.result.status, 'failed');
    assert.equal(outcome.result.diagnostics[0].code, 'apply_failed');
    assert.equal(fs.existsSync(path.join(initDir, 'config/user')), false);
    assert.deepEqual(snapshotFiles(path.join(initDir, 'config/_default')), defaultBefore);
    assert.equal(
      fs.readFileSync(path.join(initDir, 'bookmarks/export.html'), 'utf8'),
      VALID_BOOKMARK_HTML
    );
  } finally {
    fs.rmSync(initDir, { recursive: true, force: true });
  }
});

test('书签导入：首次初始化生成完整用户配置、记录结果且日志不含书签内容', () => {
  const dir = createTempRepo();
  try {
    fs.cpSync(path.join(repoRoot, 'config/_default'), path.join(dir, 'config/_default'), {
      recursive: true,
    });
    writeInput(dir, 'export.html', VALID_BOOKMARK_HTML);

    const run = runCli(dir);
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const result = readResultFile(dir, DEFAULT_RESULT_FILE);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.configInitialized, true);
    assert.equal(result.input.file, 'bookmarks/export.html');
    assert.match(result.input.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(result.counts, { valid: 1, skipped: 0, truncated: 0 });
    assert.equal(result.outputs.bookmarksYml, 'config/user/pages/bookmarks.yml');
    assert.equal(result.outputs.siteYml, 'config/user/site.yml');
    assert.equal(result.changedFiles.length, 6);
    assert.ok(result.changedFiles.includes('config/user/pages/bookmarks.yml'));
    assert.ok(result.changedFiles.includes('config/user/site.yml'));
    assert.ok(fs.existsSync(path.join(dir, 'config/user/pages/common.yml')));
    assert.ok(
      fs.readFileSync(path.join(dir, 'config/user/pages/bookmarks.yml'), 'utf8').includes('工具')
    );
    assert.equal(
      fs.existsSync(path.join(dir, 'bookmarks/export.html')),
      true,
      'CLI 默认保留原输入'
    );

    const logs = `${run.stdout}\n${run.stderr}`;
    const resultText = fs.readFileSync(path.join(dir, DEFAULT_RESULT_FILE), 'utf8');
    for (const text of [logs, resultText]) {
      assert.equal(text.includes('private.example.invalid'), false);
      assert.equal(text.includes('私密标题XYZ'), false);
      assert.equal(text.includes('<DL>'), false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('书签导入：已有配置只写允许变更，内容相同重复运行仍成功并统计跳过与截断', () => {
  const dir = createTempRepo();
  try {
    writeUserConfig(dir);
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><A HREF="https://example.com/ok">有效</A>
    <DT><A HREF="   ">   </A>
    <DT><H3>L1</H3>
    <DL><p>
      <DT><H3>L2</H3>
      <DL><p>
        <DT><H3>L3</H3>
        <DL><p>
          <DT><H3>L4</H3>
          <DL><p>
            <DT><A HREF="https://example.com/deep">深层</A>
            <DT><H3>L5</H3>
            <DL><p>
              <DT><A HREF="https://example.com/deeper">更深</A>
            </DL><p>
          </DL><p>
        </DL><p>
      </DL><p>
    </DL><p>
  </DL><p>
</DL><p>
`;
    writeInput(dir, 'export.html', html);

    const first = runCli(dir);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstResult = readResultFile(dir, DEFAULT_RESULT_FILE);
    assert.equal(firstResult.status, 'succeeded');
    assert.equal(firstResult.configInitialized, false);
    assert.deepEqual(firstResult.counts, { valid: 2, skipped: 1, truncated: 1 });
    assert.deepEqual(firstResult.changedFiles, ['config/user/pages/bookmarks.yml']);
    const generated = fs.readFileSync(path.join(dir, 'config/user/pages/bookmarks.yml'), 'utf8');

    const second = runCli(dir);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const secondResult = readResultFile(dir, DEFAULT_RESULT_FILE);
    assert.equal(secondResult.status, 'succeeded');
    assert.deepEqual(secondResult.changedFiles, []);
    assert.equal(
      fs.readFileSync(path.join(dir, 'config/user/pages/bookmarks.yml'), 'utf8'),
      generated,
      '确定性输出下内容不变'
    );
    assert.equal(fs.existsSync(path.join(dir, 'bookmarks/export.html')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('书签导入：无输入返回 skipped 与退出码 0，不创建配置或书签目录', () => {
  const dir = createTempRepo();
  try {
    const run = runCli(dir);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const result = readResultFile(dir, DEFAULT_RESULT_FILE);
    assert.equal(result.status, 'skipped');
    assert.equal(result.diagnostics[0].code, 'no_input');
    assert.equal(result.input, null);
    assert.equal(fs.existsSync(path.join(dir, 'bookmarks')), false);
    assert.equal(fs.existsSync(path.join(dir, 'config')), false);

    const outputFile = path.join(dir, 'github-output.txt');
    const pre = runPreflight(dir, { GITHUB_OUTPUT: outputFile });
    assert.equal(pre.status, 0, pre.stderr || pre.stdout);
    const output = fs.readFileSync(outputFile, 'utf8');
    assert.ok(output.includes('found=false'));
    assert.ok(output.includes('status=skipped'));
    assert.equal(readResultFile(dir, DEFAULT_RESULT_FILE).status, 'skipped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('书签导入：多文件、子目录候选和符号链接给出具体错误且不改动文件', () => {
  let dir = createTempRepo();
  try {
    writeUserConfig(dir);
    writeInput(dir, 'a.html', VALID_BOOKMARK_HTML);
    writeInput(dir, 'B.HTML', VALID_BOOKMARK_HTML);
    const configBefore = snapshotFiles(path.join(dir, 'config'));
    const run = runCli(dir);
    assert.equal(run.status, 1);
    const result = readResultFile(dir, DEFAULT_RESULT_FILE);
    assert.equal(result.status, 'failed');
    assert.ok(result.diagnostics.some((item) => item.code === 'multiple_files'));
    assert.deepEqual(snapshotFiles(path.join(dir, 'config')), configBefore);
    assert.equal(fs.existsSync(path.join(dir, 'bookmarks/a.html')), true);
    assert.equal(fs.existsSync(path.join(dir, 'bookmarks/B.HTML')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  dir = createTempRepo();
  try {
    writeUserConfig(dir);
    writeInput(dir, 'sub/nested.html', VALID_BOOKMARK_HTML);
    const run = runCli(dir);
    assert.equal(run.status, 1);
    const result = readResultFile(dir, DEFAULT_RESULT_FILE);
    assert.ok(result.diagnostics.some((item) => item.code === 'nested_candidates'));
    assert.equal(
      fs.readFileSync(path.join(dir, 'config/user/pages/bookmarks.yml'), 'utf8').includes('旧书签'),
      true
    );

    const outputFile = path.join(dir, 'preflight-output.txt');
    const pre = runPreflight(dir, { GITHUB_OUTPUT: outputFile });
    assert.equal(pre.status, 1);
    assert.ok(fs.readFileSync(outputFile, 'utf8').includes('found=false'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  dir = createTempRepo();
  try {
    writeUserConfig(dir);
    writeInput(dir, 'target.html', VALID_BOOKMARK_HTML);
    fs.mkdirSync(path.join(dir, 'outside'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'outside/other.html'), VALID_BOOKMARK_HTML, 'utf8');
    let linked = false;
    try {
      fs.symlinkSync(
        path.join(dir, 'outside/other.html'),
        path.join(dir, 'bookmarks/link.html'),
        'file'
      );
      linked = true;
    } catch {
      linked = false;
    }
    if (!linked) {
      try {
        fs.symlinkSync(
          path.join(dir, 'outside'),
          path.join(dir, 'bookmarks/linked-dir'),
          'junction'
        );
        linked = true;
      } catch {
        linked = false;
      }
    }
    assert.ok(linked, '当前环境需要支持创建符号链接或目录联接');
    const run = runCli(dir);
    assert.equal(run.status, 1);
    const result = readResultFile(dir, DEFAULT_RESULT_FILE);
    assert.ok(result.diagnostics.some((item) => item.code === 'symlink_not_supported'));
    assert.equal(
      fs.readFileSync(path.join(dir, 'config/user/pages/bookmarks.yml'), 'utf8').includes('旧书签'),
      true
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('书签导入结果校验：拒绝非成功状态、摘要变化、越界路径与基线不一致', () => {
  const dir = createTempRepo();
  try {
    writeUserConfig(dir);
    writeInput(dir, 'export.html', VALID_BOOKMARK_HTML);
    const outcome = runBookmarkImport({ rootDir: dir });
    assert.equal(outcome.exitCode, 0);
    const rawResult = readResultFile(dir, DEFAULT_RESULT_FILE);
    const result = { ...rawResult, baseCommit: 'a'.repeat(40) };

    const valid = validateResultForConsume({ rootDir: dir, result, headCommit: null });
    assert.equal(valid.ok, true, valid.errors.join('; '));
    assert.equal(
      validateResultForConsume({
        rootDir: dir,
        result: { ...result, status: 'skipped' },
        headCommit: null,
      }).ok,
      false
    );
    assert.equal(
      validateResultForConsume({
        rootDir: dir,
        result: { ...result, status: 'pending' },
        headCommit: null,
      }).ok,
      false
    );
    assert.equal(
      validateResultForConsume({ rootDir: dir, result, headCommit: 'b'.repeat(40) }).ok,
      false
    );
    assert.equal(
      validateResultForConsume({
        rootDir: dir,
        result: { ...result, changedFiles: ['config/user/../escape.yml'] },
        headCommit: null,
      }).ok,
      false
    );
    assert.equal(
      validateResultForConsume({
        rootDir: dir,
        result: { ...result, changedFiles: ['README.md'] },
        headCommit: null,
      }).ok,
      false
    );
    assert.equal(
      validateResultForConsume({
        rootDir: dir,
        result: {
          ...result,
          configInitialized: true,
          changedFiles: ['config/user/pages/bookmarks.yml'],
        },
        headCommit: null,
      }).ok,
      true
    );

    fs.appendFileSync(path.join(dir, 'bookmarks/export.html'), '\n<!-- changed -->');
    const changed = validateResultForConsume({ rootDir: dir, result, headCommit: null });
    assert.equal(changed.ok, false);
    assert.ok(changed.errors.some((error) => error.includes('摘要')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('书签导入：消费步骤只移除本次输入并提交允许的配置变更', () => {
  const { base, remote, work } = createGitRepoWithRemote();
  const outDir = createTempRepo();
  try {
    const preOut = path.join(outDir, 'pre.txt');
    const consumeOut = path.join(outDir, 'consume.txt');
    const pre = runPreflight(work, { GITHUB_OUTPUT: preOut });
    assert.equal(pre.status, 0, pre.stderr || pre.stdout);
    assert.ok(fs.readFileSync(preOut, 'utf8').includes('found=true'));

    const cli = runCli(work);
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);

    const beforeHead = runGit(work, ['rev-parse', 'HEAD']);
    const consume = spawnSync(process.execPath, [consumeScript], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_REF_NAME: 'main',
        MENAV_PUSH_URL: remote,
        GITHUB_OUTPUT: consumeOut,
      },
    });
    assert.equal(consume.status, 0, consume.stderr || consume.stdout);
    const newHead = runGit(work, ['rev-parse', 'HEAD']);
    assert.notEqual(newHead, beforeHead);
    assert.equal(runGit(remote, ['rev-parse', 'refs/heads/main']), newHead);
    assert.ok(fs.readFileSync(consumeOut, 'utf8').includes(`output_sha=${newHead}`));
    assert.equal(fs.existsSync(path.join(work, 'bookmarks/export.html')), false);
    const committed = runGit(work, ['show', '--name-only', '--format=', 'HEAD'])
      .split('\n')
      .filter(Boolean)
      .sort();
    assert.deepEqual(committed, ['bookmarks/export.html', 'config/user/pages/bookmarks.yml']);
    assert.equal(fs.existsSync(path.join(work, 'dev/bookmark-import-result.json')), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('书签导入：失败结果会被消费步骤拒绝，不清理输入也不产生提交', () => {
  const { base, remote, work } = createGitRepoWithRemote();
  const outDir = createTempRepo();
  try {
    writeInput(
      work,
      'export.html',
      '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>\n  <DL><p>\n  </DL><p>\n</DL><p>\n'
    );
    const pre = runPreflight(work, { GITHUB_OUTPUT: path.join(outDir, 'pre.txt') });
    assert.equal(pre.status, 0, pre.stderr || pre.stdout);
    const cli = runCli(work);
    assert.equal(cli.status, 1);
    const head = runGit(work, ['rev-parse', 'HEAD']);

    const consumeOut = path.join(outDir, 'consume.txt');
    const consume = spawnSync(process.execPath, [consumeScript], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_REF_NAME: 'main',
        MENAV_PUSH_URL: remote,
        GITHUB_OUTPUT: consumeOut,
      },
    });
    assert.equal(consume.status, 1);
    assert.ok((consume.stderr || '').includes('导入结果校验失败'));
    assert.equal(runGit(work, ['rev-parse', 'HEAD']), head);
    assert.equal(runGit(remote, ['rev-parse', 'refs/heads/main']), head);
    assert.equal(fs.existsSync(path.join(work, 'bookmarks/export.html')), true);
    assert.equal(fs.existsSync(consumeOut), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('书签导入：单个大写扩展名 HTML 可正常导入', () => {
  const dir = createTempRepo();
  try {
    writeUserConfig(dir);
    writeInput(dir, 'EXPORT.HTML', VALID_BOOKMARK_HTML);
    const run = runCli(dir);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const result = readResultFile(dir, DEFAULT_RESULT_FILE);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.input.file, 'bookmarks/EXPORT.HTML');
    assert.equal(result.counts.valid, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('书签导入：分支前移或推送被拒绝时停止，不发布错误版本', () => {
  const { base, remote, work } = createGitRepoWithRemote();
  const outDir = createTempRepo();
  try {
    const pre = runPreflight(work, { GITHUB_OUTPUT: path.join(outDir, 'pre.txt') });
    assert.equal(pre.status, 0, pre.stderr || pre.stdout);
    const cli = runCli(work);
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const beforeHead = runGit(work, ['rev-parse', 'HEAD']);

    const other = path.join(base, 'other');
    runGit(base, ['clone', '-b', 'main', remote, other]);
    runGit(other, ['config', 'user.name', 'Other']);
    runGit(other, ['config', 'user.email', 'other@example.com']);
    fs.writeFileSync(path.join(other, 'README.md'), 'concurrent change\n', 'utf8');
    runGit(other, ['add', '-A']);
    runGit(other, ['commit', '-m', 'concurrent']);
    runGit(other, ['push', 'origin', 'main']);
    const remoteHead = runGit(remote, ['rev-parse', 'refs/heads/main']);

    const consume = spawnSync(process.execPath, [consumeScript], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_REF_NAME: 'main', MENAV_PUSH_URL: remote },
    });
    assert.equal(consume.status, 1);
    assert.ok((consume.stderr || '').includes('已前移'));
    assert.equal(runGit(work, ['rev-parse', 'HEAD']), beforeHead);
    assert.equal(runGit(remote, ['rev-parse', 'refs/heads/main']), remoteHead);
    assert.equal(fs.existsSync(path.join(work, 'bookmarks/export.html')), true, '失败时保留输入');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }

  const second = createGitRepoWithRemote();
  const outDir2 = createTempRepo();
  try {
    const pre = runPreflight(second.work, { GITHUB_OUTPUT: path.join(outDir2, 'pre.txt') });
    assert.equal(pre.status, 0, pre.stderr || pre.stdout);
    const cli = runCli(second.work);
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    const remoteBefore = runGit(second.remote, ['rev-parse', 'refs/heads/main']);

    const hookPath = path.join(second.remote, 'hooks', 'pre-receive');
    fs.writeFileSync(hookPath, '#!/bin/sh\necho rejected >&2\nexit 1\n', { mode: 0o755 });

    const consumeOut = path.join(outDir2, 'consume.txt');
    const consume = spawnSync(process.execPath, [consumeScript], {
      cwd: second.work,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_REF_NAME: 'main',
        MENAV_PUSH_URL: second.remote,
        GITHUB_OUTPUT: consumeOut,
      },
    });
    assert.equal(consume.status, 1);
    assert.ok((consume.stderr || '').includes('推送失败'));
    assert.equal(runGit(second.remote, ['rev-parse', 'refs/heads/main']), remoteBefore);
    assert.equal(fs.existsSync(consumeOut), false, '推送失败不写入成功输出');
  } finally {
    fs.rmSync(second.base, { recursive: true, force: true });
    fs.rmSync(outDir2, { recursive: true, force: true });
  }
});

test('deploy workflow：预检先于安装，失败阻断，成功按实际输出提交构建', () => {
  const deployWorkflow = fs.readFileSync(
    path.join(repoRoot, '.github/workflows/deploy.yml'),
    'utf8'
  );

  const preflightIndex = deployWorkflow.indexOf('bookmark-import-preflight.cjs');
  const installIndex = deployWorkflow.indexOf('run: npm ci');
  assert.ok(preflightIndex > 0 && installIndex > 0);
  assert.ok(preflightIndex < installIndex, '预检必须在 npm ci 之前');
  assert.ok(deployWorkflow.includes("steps.preflight.outputs.found == 'true'"));
  assert.ok(
    deployWorkflow.split("steps.preflight.outputs.found == 'true'").length - 1 >= 4,
    '安装、导入与消费步骤都应在找到输入时才执行'
  );
  assert.ok(deployWorkflow.includes('npm run import-bookmarks'));
  assert.ok(deployWorkflow.includes('bookmark-import-consume.cjs'));
  assert.equal(deployWorkflow.includes('git add -A config/user bookmarks'), false);
  assert.equal(deployWorkflow.includes('find bookmarks -type f -name "*.html" -delete'), false);
  assert.ok(
    deployWorkflow.includes('output_sha: ${{ steps.consume.outputs.output_sha || github.sha }}')
  );
  assert.ok(
    deployWorkflow.includes('ref: ${{ needs.bookmarks.outputs.output_sha || github.sha }}')
  );
  assert.ok(deployWorkflow.includes('refs/remotes/origin/main'));
  assert.ok(
    deployWorkflow.includes(
      "needs.bookmarks.result == 'success' || needs.bookmarks.result == 'skipped'"
    )
  );
});
