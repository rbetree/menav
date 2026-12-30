const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const yaml = require('js-yaml');

const { parseBookmarks } = require('../src/lib/bookmarks/parser-core.ts');
const {
  MAX_BOOKMARK_INPUT_BYTES,
  checkImportLimits,
  findDuplicateGroups,
  flattenImportCategories,
  isValidBookmarkUrl,
  normalizeBookmarkCategories,
} = require('../src/lib/bookmarks/import-rules.ts');
const {
  buildImportPlan,
  buildPlanDiagnostics,
  buildPreviewResult,
  flattenCurrentSites,
} = require('../src/lib/bookmarks/import-plan.ts');
const { generateBookmarksYaml } = require('../src/lib/bookmarks/serializer.ts');
const { upsertBookmarksNavText } = require('../src/lib/bookmarks/nav.ts');
const { createZip } = require('../src/lib/bookmarks/zip.ts');
const {
  applyPreviewYaml,
  createPreviewBackup,
  getPreviewState,
  undoPreviewBackup,
} = require('../src/lib/bookmarks/preview-store.ts');
const { startPreviewServer } = require('../src/lib/bookmarks/preview-server.ts');
const {
  loadConfig,
  loadModularConfig,
  getConfigValidationErrors,
} = require('../src/lib/config/index.ts');
const { buildSiteModel } = require('../src/lib/site-model/index.ts');
const { buildSearchIndex } = require('../src/lib/search-index/index.ts');
const { runBookmarkImport } = require('../src/lib/bookmarks/import-runner.ts');

const SAMPLE_HTML = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><A HREF="https://root.example.com/?r=1#top">根书签</A>
    <DT><H3>工具</H3>
    <DL><p>
      <DT><A HREF="https://existing.example.com/">已有</A>
      <DT><A HREF="https://conflict.example.com/new">冲突</A>
      <DT><A HREF="https://dup.example.com/p?q=1#frag">重复一</A>
      <DT><A HREF="javascript:alert(1)">危险</A>
      <DT><A HREF="https://empty-name.example.com/">   </A>
    </DL><p>
    <DT><H3>资料</H3>
    <DL><p>
      <DT><A HREF="https://dup.example.com/p?q=1#frag">重复二</A>
      <DT><A HREF="https://dup.example.com/p?q=2#frag">不同查询</A>
      <DT><A HREF="https://dup.example.com/p?q=1#frag2">不同片段</A>
    </DL><p>
  </DL><p>
</DL><p>
`;

const CURRENT_CATEGORIES = [
  {
    name: '工具',
    icon: 'fas fa-tools',
    sites: [
      {
        name: '已有',
        url: 'https://existing.example.com/',
        icon: 'fas fa-link',
        description: '保留描述',
      },
      {
        name: '冲突',
        url: 'https://conflict.example.com/old',
        icon: 'fas fa-link',
        description: '旧',
      },
    ],
  },
  {
    name: '其他',
    sites: [{ name: '其他站', url: 'https://other.example.com/' }],
  },
];

const EXPORTED_YAML = `# 自动生成的书签配置文件
title: 书签
subtitle: 我的书签
template: bookmarks
categories:
  - name: 常用
    icon: fas fa-star
    sites:
      - name: Example
        url: https://example.com/
        icon: fas fa-link
        description: ''
`;

function parseSample() {
  const parsed = parseBookmarks(SAMPLE_HTML, {
    info: () => {},
    warn: () => {},
    error: () => {},
  });
  const normalized = normalizeBookmarkCategories(parsed.categories);
  return { normalized, truncated: parsed.truncated ?? 0 };
}

function allFolderIds(normalized) {
  return flattenImportCategories(normalized.categories).folders.map((folder) => folder.id);
}

function folderIdByPath(folders, folderPath) {
  const found = folders.find((folder) => folder.path.join('/') === folderPath);
  assert.ok(found, `未找到目录：${folderPath}`);
  return found.id;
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

function writeRepoFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(root, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
}

function createPreviewRepo(options = {}) {
  const { withUser = true } = options;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-preview-'));
  const files = {
    'config/_default/site.yml':
      'title: Default\nnavigation:\n  - name: 书签\n    icon: fas fa-bookmark\n    id: bookmarks\n',
    'config/_default/pages/bookmarks.yml':
      'title: 默认书签\ntemplate: bookmarks\ncategories:\n  - name: 默认\n    sites:\n      - name: Default\n        url: https://default.example.com/\n',
  };
  if (withUser) {
    files['config/user/site.yml'] = 'title: User\nnavigation:\n  - name: 首页\n    id: common\n';
    files['config/user/pages/bookmarks.yml'] =
      'title: 我的书签\nsubtitle: 我的书签\ntemplate: bookmarks\ncategories:\n  - name: 常用\n    icon: fas fa-star\n    sites:\n      - name: Example\n        url: https://example.com/\n        icon: fas fa-link\n        description: 原有\n';
    files['config/user/pages/common.yml'] = 'title: 首页\ncategories: []\n';
  }
  writeRepoFiles(root, files);
  return root;
}

function parseZip(bytes) {
  const buffer = Buffer.from(bytes);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, 'ZIP 缺少 EOCD');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = {};
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const method = buffer.readUInt16LE(offset + 10);
    assert.equal(method, 0, 'ZIP 应为 store 不压缩');
    const crc = buffer.readUInt32LE(offset + 16);
    const size = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = buffer.subarray(dataStart, dataStart + size);
    assert.equal(crc32(data), crc, `${name} CRC 不一致`);
    entries[name] = data.toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i];
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

test('本地导入规则：有效地址只接受 http/https，并给出无效原因与计数', () => {
  assert.equal(isValidBookmarkUrl('https://example.com/?a=1#b'), true);
  assert.equal(isValidBookmarkUrl('http://example.com/'), true);
  assert.equal(isValidBookmarkUrl('javascript:alert(1)'), false);
  assert.equal(isValidBookmarkUrl('ftp://example.com/'), false);
  assert.equal(isValidBookmarkUrl('/relative'), false);
  assert.equal(isValidBookmarkUrl(''), false);

  const { normalized, truncated } = parseSample();
  assert.equal(truncated, 0);
  assert.equal(normalized.valid, 7);
  assert.equal(normalized.skipped, 2);
  assert.deepEqual(normalized.invalid.map((item) => item.reason).sort(), [
    'empty-name',
    'unsafe-url',
  ]);
  const unsafe = normalized.invalid.find((item) => item.reason === 'unsafe-url');
  assert.deepEqual(unsafe.folderPath, ['工具']);
  assert.equal(unsafe.name, '危险');
  const emptyName = normalized.invalid.find((item) => item.reason === 'empty-name');
  assert.deepEqual(emptyName.folderPath, ['工具']);
});

test('本地导入规则：重复项按完整 URL 比较，保留查询参数与片段并标记跨目录', () => {
  const { normalized } = parseSample();
  const { folders, sites } = flattenImportCategories(normalized.categories);
  const groups = findDuplicateGroups(sites);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].url, 'https://dup.example.com/p?q=1#frag');
  assert.equal(groups[0].siteIds.length, 2);
  assert.equal(groups[0].crossFolder, true);
  assert.deepEqual(
    groups[0].folderPaths.map((folderPath) => folderPath.join('/')),
    ['工具', '资料']
  );
  const folderPaths = folders.map((folder) => folder.path.join('/'));
  assert.ok(folderPaths.includes('根目录书签'));
  assert.ok(folderPaths.includes('工具'));
  assert.ok(folderPaths.includes('资料'));
});

test('本地导入规则：超大文件与超量链接给出限制提示', () => {
  assert.equal(checkImportLimits({ bytes: 1024, valid: 1 }).ok, true);
  const tooLarge = checkImportLimits({ bytes: MAX_BOOKMARK_INPUT_BYTES + 1, valid: 1 });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.issues[0].code, 'input-too-large');
  const tooMany = checkImportLimits({ bytes: 1024, valid: 100_001 });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.issues[0].code, 'too-many-links');
});

test('本地导入差异：默认合并只新增，不覆盖已有地址与同名冲突', () => {
  const { normalized, truncated } = parseSample();
  const { folders } = flattenImportCategories(normalized.categories);
  const plan = buildImportPlan({
    normalized,
    truncated,
    currentCategories: CURRENT_CATEGORIES,
    selectedFolderIds: allFolderIds(normalized),
  });

  assert.equal(plan.hasCurrent, true);
  assert.equal(plan.summary.add, 4);
  assert.equal(plan.summary.replace, 0);
  assert.equal(plan.summary.ignore, 3);
  assert.equal(plan.summary.alreadyExists, 1);
  assert.equal(plan.summary.replaceDisabled, 1);
  assert.equal(plan.summary.duplicate, 1);

  const byUrl = new Map(plan.entries.map((entry) => [entry.url, entry]));
  assert.equal(byUrl.get('https://existing.example.com/').reason, 'already-exists');
  const conflict = byUrl.get('https://conflict.example.com/new');
  assert.equal(conflict.status, 'ignore');
  assert.equal(conflict.reason, 'replace-disabled');
  assert.equal(conflict.conflict.url, 'https://conflict.example.com/old');
  assert.equal(byUrl.get('https://root.example.com/?r=1#top').status, 'add');
  assert.deepEqual(
    plan.entries
      .filter((entry) => entry.url === 'https://dup.example.com/p?q=1#frag')
      .map((entry) => entry.status),
    ['add', 'ignore']
  );
  assert.equal(byUrl.get('https://dup.example.com/p?q=2#frag').status, 'add');
  assert.equal(byUrl.get('https://dup.example.com/p?q=1#frag2').status, 'add');

  const output = plan.outputCategories;
  const tools = output.find((category) => category.name === '工具');
  assert.ok(tools);
  assert.equal(tools.sites.length, 3, '保留原有两条并追加一条新增');
  assert.equal(tools.sites[1].url, 'https://conflict.example.com/old', '默认不覆盖同名冲突');
  assert.equal(tools.sites[1].description, '旧');
  assert.equal(tools.sites[2].url, 'https://dup.example.com/p?q=1#frag');
  const other = output.find((category) => category.name === '其他');
  assert.ok(other, '未涉及的现有分类应保留');
  const root = output.find((category) => category.name === '根目录书签');
  assert.ok(root);
  assert.equal(root.sites[0].url, 'https://root.example.com/?r=1#top');
  const docs = output.find((category) => category.name === '资料');
  assert.deepEqual(
    docs.sites.map((site) => site.url),
    ['https://dup.example.com/p?q=2#frag', 'https://dup.example.com/p?q=1#frag2']
  );
  assert.equal(folders.length, 3);
});

test('本地导入差异：允许替换同名书签时原地替换地址并保留其他字段', () => {
  const { normalized, truncated } = parseSample();
  const plan = buildImportPlan({
    normalized,
    truncated,
    currentCategories: CURRENT_CATEGORIES,
    selectedFolderIds: allFolderIds(normalized),
    allowReplace: true,
  });
  assert.equal(plan.summary.replace, 1);
  assert.equal(plan.summary.replaceDisabled, 0);
  const replaced = plan.entries.find((entry) => entry.status === 'replace');
  assert.equal(replaced.url, 'https://conflict.example.com/new');
  const tools = plan.outputCategories.find((category) => category.name === '工具');
  const conflict = tools.sites.find((site) => site.name === '冲突');
  assert.equal(conflict.url, 'https://conflict.example.com/new');
  assert.equal(conflict.description, '旧');
  assert.equal(tools.sites.length, 3);
});

test('本地导入差异：跨目录重复可由用户选择全部保留或指定条目，未勾选目录被忽略', () => {
  const { normalized, truncated } = parseSample();
  const { folders } = flattenImportCategories(normalized.categories);
  const allIds = folders.map((folder) => folder.id);
  const dupUrl = 'https://dup.example.com/p?q=1#frag';
  const dupGroup = findDuplicateGroups(flattenImportCategories(normalized.categories).sites)[0];

  const keepAll = buildImportPlan({
    normalized,
    truncated,
    currentCategories: CURRENT_CATEGORIES,
    selectedFolderIds: allIds,
    duplicateChoices: { [dupUrl]: 'all' },
  });
  assert.equal(keepAll.summary.duplicate, 0);
  assert.equal(keepAll.summary.add, 5);
  assert.equal(
    keepAll.entries
      .filter((entry) => entry.url === dupUrl)
      .every((entry) => entry.status === 'add'),
    true
  );

  const keepSecond = buildImportPlan({
    normalized,
    truncated,
    currentCategories: CURRENT_CATEGORIES,
    selectedFolderIds: allIds,
    duplicateChoices: { [dupUrl]: dupGroup.siteIds[1] },
  });
  const dupEntries = keepSecond.entries.filter((entry) => entry.url === dupUrl);
  assert.deepEqual(
    dupEntries.map((entry) => entry.status),
    ['ignore', 'add']
  );
  assert.equal(dupEntries[0].reason, 'duplicate');

  const docsId = folderIdByPath(folders, '资料');
  const withoutDocs = buildImportPlan({
    normalized,
    truncated,
    currentCategories: CURRENT_CATEGORIES,
    selectedFolderIds: allIds.filter((id) => id !== docsId),
  });
  assert.equal(withoutDocs.summary.unselected, 3);
  assert.equal(
    withoutDocs.entries
      .filter((entry) => entry.folderPath.join('/') === '资料')
      .every((entry) => entry.reason === 'unselected'),
    true
  );
  assert.equal(
    withoutDocs.outputCategories.some((category) => category.name === '资料'),
    false
  );
});

test('本地导入差异：替换整个书签页时标出保留、替换、新增与将移除的现有书签', () => {
  const { normalized, truncated } = parseSample();
  const plan = buildImportPlan({
    normalized,
    truncated,
    currentCategories: CURRENT_CATEGORIES,
    selectedFolderIds: allFolderIds(normalized),
    mode: 'replace-page',
  });
  assert.equal(plan.summary.keep, 1);
  assert.equal(plan.summary.replace, 1);
  assert.equal(plan.summary.add, 4);
  assert.equal(plan.summary.ignore, 1);
  assert.equal(plan.summary.remove, 2);
  assert.deepEqual(plan.removed.map((site) => site.url).sort(), [
    'https://conflict.example.com/old',
    'https://other.example.com/',
  ]);
  assert.deepEqual(
    plan.outputCategories.map((category) => category.name),
    ['根目录书签', '工具', '资料']
  );
  const tools = plan.outputCategories.find((category) => category.name === '工具');
  assert.deepEqual(
    tools.sites.map((site) => site.url),
    [
      'https://existing.example.com/',
      'https://conflict.example.com/new',
      'https://dup.example.com/p?q=1#frag',
    ]
  );
  const diagnostics = buildPlanDiagnostics(plan);
  const codes = diagnostics.map((item) => item.code);
  assert.ok(codes.includes('invalid_links_skipped'));
  assert.ok(codes.includes('duplicates_ignored'));
  assert.ok(codes.includes('existing_bookmarks_removed'));
});

test('本地导入导出：YAML 经配置加载、校验、站点模型与搜索索引回读', () => {
  const { normalized, truncated } = parseSample();
  const plan = buildImportPlan({
    normalized,
    truncated,
    currentCategories: CURRENT_CATEGORIES,
    selectedFolderIds: allFolderIds(normalized),
  });
  const yamlText = generateBookmarksYaml(
    { categories: plan.outputCategories },
    { deterministic: true, title: '书签', subtitle: '我的书签', template: 'bookmarks' }
  );
  assert.ok(yamlText);
  assert.doesNotMatch(yamlText, /生成于/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-preview-export-'));
  try {
    writeRepoFiles(root, {
      'site.yml':
        'title: 导出回读\nnavigation:\n  - name: 书签\n    icon: fas fa-bookmark\n    id: bookmarks\n',
      'pages/bookmarks.yml': yamlText,
    });
    const config = withEnv('MENAV_CONFIG_DIR', root, () => loadConfig());
    assert.deepEqual(getConfigValidationErrors(config), []);
    const model = buildSiteModel({ config, externalData: {} });
    const index = buildSearchIndex(model);
    const urls = index.items.map((item) => item.url).filter(Boolean);
    assert.ok(urls.includes('https://root.example.com/?r=1#top'));
    assert.ok(urls.includes('https://dup.example.com/p?q=2#frag'));
    assert.ok(urls.includes('https://conflict.example.com/old'), '默认合并不覆盖同名冲突');
    assert.ok(!urls.includes('https://conflict.example.com/new'));
    assert.ok(urls.includes('https://other.example.com/'), '未涉及的现有书签应保留');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本地导入导出：预览结果沿用 T02 结果定义字段', () => {
  const { normalized, truncated } = parseSample();
  const plan = buildImportPlan({
    normalized,
    truncated,
    currentCategories: CURRENT_CATEGORIES,
    selectedFolderIds: allFolderIds(normalized),
  });
  const result = buildPreviewResult({
    file: 'bookmarks.html',
    sha256: 'a'.repeat(64),
    bytes: 1234,
    normalized: plan.normalized,
    truncated: plan.truncated,
    diagnostics: buildPlanDiagnostics(plan),
    changedFiles: ['config/user/pages/bookmarks.yml'],
    configInitialized: false,
  });
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.baseCommit, null);
  assert.deepEqual(result.counts, { valid: 7, skipped: 2, truncated: 0 });
  assert.equal(result.outputs.bookmarksYml, 'config/user/pages/bookmarks.yml');
  assert.deepEqual(result.changedFiles, ['config/user/pages/bookmarks.yml']);
});

test('本地导入导出：配置包 ZIP 可被标准结构读取且内容完整', () => {
  const zip = createZip(
    [
      { path: 'config/user/pages/bookmarks.yml', content: 'template: bookmarks\n' },
      { path: 'config/user/site.yml', content: 'title: 站点\n' },
      { path: 'import-result.json', content: '{"schemaVersion":1}\n' },
    ],
    { date: new Date('2026-12-31T00:00:00Z') }
  );
  const entries = parseZip(zip);
  assert.deepEqual(Object.keys(entries).sort(), [
    'config/user/pages/bookmarks.yml',
    'config/user/site.yml',
    'import-result.json',
  ]);
  assert.equal(entries['config/user/pages/bookmarks.yml'], 'template: bookmarks\n');
  assert.equal(entries['import-result.json'], '{"schemaVersion":1}\n');
});

test('本地导入：导航文本插入复用同一规则，flow 写法返回诊断且不改内容', () => {
  const block = upsertBookmarksNavText('title: T\nnavigation:\n  - name: 首页\n    id: common\n');
  assert.equal(block.result.updated, true);
  assert.match(block.content, /id: bookmarks/);
  assert.equal(yaml.load(block.content).navigation.length, 2);

  const existing = upsertBookmarksNavText(
    'title: T\nnavigation:\n  - name: 书签\n    id: bookmarks\n'
  );
  assert.equal(existing.result.updated, false);
  assert.equal(existing.result.reason, 'already_present');

  const flow = 'title: T\nnavigation: [{ name: 首页, id: common }]\n';
  const flowResult = upsertBookmarksNavText(flow);
  assert.equal(flowResult.result.updated, false);
  assert.equal(flowResult.result.reason, 'flow_navigation_not_supported');
  assert.equal(flowResult.content, flow);
});

test('本地导入应用：备份、校验、写入与撤销恢复原配置', () => {
  const root = createPreviewRepo();
  try {
    const beforeBookmarks = fs.readFileSync(
      path.join(root, 'config/user/pages/bookmarks.yml'),
      'utf8'
    );
    const beforeSite = fs.readFileSync(path.join(root, 'config/user/site.yml'), 'utf8');
    const initialState = getPreviewState(root);
    assert.equal(initialState.bookmarksYmlRel, 'config/user/pages/bookmarks.yml');
    assert.equal(initialState.siteHasBookmarksNav, false);
    assert.equal(initialState.backups.length, 0);

    const invalid = applyPreviewYaml(root, 'title: 坏\ntemplate: page\ncategories: []\n');
    assert.equal(invalid.ok, false);
    assert.equal(
      fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8'),
      beforeBookmarks
    );

    const applied = applyPreviewYaml(root, EXPORTED_YAML, {
      input: { file: 'bookmarks.html', sha256: 'b'.repeat(64), bytes: 100 },
      counts: { valid: 1, skipped: 0, truncated: 0 },
      diagnostics: [],
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.configInitialized, false);
    assert.deepEqual(applied.changedFiles, [
      'config/user/pages/bookmarks.yml',
      'config/user/site.yml',
    ]);
    assert.ok(applied.backupId);
    assert.equal(
      fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8'),
      EXPORTED_YAML
    );
    assert.match(fs.readFileSync(path.join(root, 'config/user/site.yml'), 'utf8'), /id: bookmarks/);
    assert.equal(
      fs.existsSync(
        path.join(root, 'dev/bookmark-import-backups', applied.backupId, 'result.json')
      ),
      true
    );
    const afterApply = getPreviewState(root);
    assert.equal(afterApply.siteHasBookmarksNav, true);
    assert.equal(afterApply.backups.length, 1);

    const noop = applyPreviewYaml(root, EXPORTED_YAML, {
      input: { file: 'bookmarks.html', sha256: 'b'.repeat(64), bytes: 100 },
      counts: { valid: 1, skipped: 0, truncated: 0 },
    });
    assert.equal(noop.ok, true);
    assert.deepEqual(noop.changedFiles, []);
    assert.equal(noop.backupId, null);

    const undone = undoPreviewBackup(root);
    assert.equal(undone.ok, true);
    assert.equal(undone.backupId, applied.backupId);
    assert.deepEqual(undone.restoredFiles.sort(), [
      'config/user/pages/bookmarks.yml',
      'config/user/site.yml',
    ]);
    assert.equal(
      fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8'),
      beforeBookmarks
    );
    assert.equal(fs.readFileSync(path.join(root, 'config/user/site.yml'), 'utf8'), beforeSite);

    const secondUndo = undoPreviewBackup(root);
    assert.equal(secondUndo.ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本地导入应用：缺少 config/user 时从 _default 初始化，撤销后移除新建目录', () => {
  const root = createPreviewRepo({ withUser: false });
  try {
    const state = getPreviewState(root);
    assert.equal(state.configDirRel, 'config/_default');
    assert.equal(state.configUserExists, false);

    const applied = applyPreviewYaml(root, EXPORTED_YAML);
    assert.equal(applied.ok, true);
    assert.equal(applied.configInitialized, true);
    assert.ok(applied.changedFiles.includes('config/user/pages/bookmarks.yml'));
    assert.equal(fs.existsSync(path.join(root, 'config/user/site.yml')), true);
    assert.equal(fs.existsSync(path.join(root, 'config/user/pages/bookmarks.yml')), true);
    const userConfig = loadModularConfig(path.join(root, 'config/user'));
    assert.deepEqual(getConfigValidationErrors(userConfig), []);

    const undone = undoPreviewBackup(root);
    assert.equal(undone.ok, true);
    assert.equal(undone.removedConfigUser, true);
    assert.equal(fs.existsSync(path.join(root, 'config/user')), false);
    assert.equal(fs.existsSync(path.join(root, 'config/_default/pages/bookmarks.yml')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本地导入应用：手动备份可用于恢复，且配置校验失败时不写入', () => {
  const root = createPreviewRepo();
  try {
    const original = fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8');
    const backup = createPreviewBackup(root, 'manual');
    assert.equal(backup.configDirBefore, 'config/user');

    fs.writeFileSync(
      path.join(root, 'config/user/pages/bookmarks.yml'),
      'title: 手工修改\ntemplate: bookmarks\ncategories: []\n',
      'utf8'
    );
    const restored = undoPreviewBackup(root, backup.id);
    assert.equal(restored.ok, true);
    assert.equal(
      fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8'),
      original
    );

    const badYaml = 'title: 坏配置\ntemplate: bookmarks\ncategories: []\nunknownTop: 1\n';
    const badResult = applyPreviewYaml(root, badYaml);
    assert.equal(badResult.ok, false);
    assert.equal(
      fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8'),
      original,
      '未写入时应保持原内容'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本地导入应用：非法页面结构被拒绝且不改动文件', () => {
  const root = createPreviewRepo();
  try {
    const original = fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8');
    const cases = [
      'not: [valid',
      '- just\n- list\n',
      'title: 无模板\ncategories: []\n',
      'title: 模板错\ntemplate: page\ncategories: []\n',
      'title: 分类类型错\ntemplate: bookmarks\ncategories: nope\n',
    ];
    for (const yamlText of cases) {
      const result = applyPreviewYaml(root, yamlText);
      assert.equal(result.ok, false, yamlText);
      assert.ok(result.issues.length > 0);
    }
    assert.equal(
      fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8'),
      original
    );
    assert.equal(getPreviewState(root).backups.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本地导入服务：同源 API 完成状态读取、备份、应用与撤销，拒绝跨源请求', async () => {
  const root = createPreviewRepo();
  let started;
  try {
    started = await startPreviewServer({ rootDir: root, port: 0 });
    const htmlResponse = await fetch(started.url);
    assert.equal(htmlResponse.status, 200);
    assert.match(htmlResponse.headers.get('content-security-policy') || '', /default-src 'self'/);
    const html = await htmlResponse.text();
    assert.doesNotMatch(html, /https?:\/\//, '页面 HTML 不应引用外部地址');

    const stateResponse = await fetch(`${started.url}api/state`).then((response) =>
      response.json()
    );
    assert.equal(stateResponse.ok, true);
    assert.equal(stateResponse.state.configDirRel, 'config/user');

    const configFiles = await fetch(`${started.url}api/config-files`).then((response) =>
      response.json()
    );
    assert.equal(configFiles.ok, true);
    assert.ok(configFiles.files.some((file) => file.rel === 'pages/bookmarks.yml'));

    const crossOrigin = await fetch(`${started.url}api/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ yaml: EXPORTED_YAML }),
    });
    assert.equal(crossOrigin.status, 403);

    const backup = await fetch(`${started.url}api/backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then((response) => response.json());
    assert.equal(backup.ok, true);

    const apply = await fetch(`${started.url}api/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        yaml: EXPORTED_YAML,
        input: { file: 'bookmarks.html', sha256: 'c'.repeat(64), bytes: 10 },
        counts: { valid: 1, skipped: 0, truncated: 0 },
      }),
    }).then((response) => response.json());
    assert.equal(apply.ok, true);
    assert.equal(apply.backupId !== null, true);
    assert.equal(
      fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8'),
      EXPORTED_YAML
    );

    const undo = await fetch(`${started.url}api/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then((response) => response.json());
    assert.equal(undo.ok, true);
    assert.equal(
      fs
        .readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8')
        .includes('https://example.com/'),
      true
    );
  } finally {
    if (started) await started.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本地导入与 CLI 共用同一套解析计数和规范化规则', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-preview-cli-parity-'));
  try {
    writeRepoFiles(root, {
      'config/user/site.yml':
        'title: Test Site\nnavigation:\n  - name: 书签\n    icon: fas fa-bookmark\n    id: bookmarks\n',
      'config/user/pages/bookmarks.yml': 'title: 旧书签\ntemplate: bookmarks\ncategories: []\n',
      'bookmarks/export.html': SAMPLE_HTML,
    });
    const outcome = withEnv('MENAV_BOOKMARKS_DETERMINISTIC', '1', () =>
      runBookmarkImport({ rootDir: root })
    );
    assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.result.diagnostics));
    const { normalized } = parseSample();
    assert.deepEqual(outcome.result.counts, {
      valid: normalized.valid,
      skipped: normalized.skipped,
      truncated: 0,
    });
    const generated = yaml.load(
      fs.readFileSync(path.join(root, 'config/user/pages/bookmarks.yml'), 'utf8')
    );
    const cliSites = flattenCurrentSites(generated.categories);
    const sharedSites = flattenImportCategories(normalized.categories).sites.map((site) => ({
      folderPath: site.folderPath,
      name: site.name,
      url: site.url,
    }));
    assert.deepEqual(
      cliSites.map((site) => `${site.folderPath.join('/')}|${site.name}|${site.url}`),
      sharedSites.map((site) => `${site.folderPath.join('/')}|${site.name}|${site.url}`)
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
