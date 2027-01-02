const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SEARCH_RESULT_LIMIT,
  normalizeSearchTerm,
  rankSearchItem,
  searchIndexItems,
} = require('../src/runtime/app/search/ranking.ts');
const { pinyinMatchScript } = require('../assets/pinyin-match.ts');

function loadPinyinMatcher() {
  const moduleRef = { exports: {} };
  new Function('module', 'exports', pinyinMatchScript)(moduleRef, moduleRef.exports);
  return moduleRef.exports;
}

function makeItem(title, pageId = 'common', description = '') {
  return {
    pageId,
    title,
    description,
    url: `https://example.com/${encodeURIComponent(title)}`,
    icon: 'fas fa-link',
    type: 'site',
    searchText: `${title} ${description}`.trim().toLowerCase(),
  };
}

function buildThreeThousandSample() {
  const items = [];
  for (let i = 1; i <= 2999; i += 1) {
    const suffix = String(i).padStart(4, '0');
    items.push(makeItem(`文档工具 ${suffix}`, i % 2 === 0 ? 'projects' : 'common', '文档工具集合'));
  }
  // 复现步骤：精确项最后追加
  items.push(makeItem('文档', 'articles', '精确匹配'));
  return items;
}

test('搜索排序：3,000 条样本精确项第一，总数真实且只返回前 200 条', () => {
  const sample = buildThreeThousandSample();
  const result = searchIndexItems(sample, '文档', { pinyinMatcher: null });

  assert.equal(result.totalMatches, 3000);
  assert.equal(result.matchedItems.length, SEARCH_RESULT_LIMIT);
  assert.equal(result.matchedItems[0].title, '文档');
  assert.equal(result.matchedItems[0].pageId, 'articles');
  assert.equal(result.matchedItems[1].title, '文档工具 0001');
  assert.equal(result.matchedItems[199].title, '文档工具 0199');
  assert.ok(
    result.matchedItems.every((item) => item.title.includes('文档')),
    '返回的每条都应是匹配项'
  );

  const pageIds = new Set(result.matchedItems.map((item) => item.pageId));
  assert.ok(pageIds.has('articles'), '精确项所在页应在结果中');
  assert.ok(pageIds.has('common') && pageIds.has('projects'), '结果应跨页面');

  const limited = searchIndexItems(sample, '文档', { limit: 10, pinyinMatcher: null });
  assert.equal(limited.totalMatches, 3000);
  assert.equal(limited.matchedItems.length, 10);
});

test('搜索排序：按标题完全相同、前缀、包含、描述分层，同级保持原序', () => {
  const items = [
    makeItem('效率站', 'common', '工具导航'),
    makeItem('开发工具', 'common'),
    makeItem('工具大全', 'projects'),
    makeItem('工具', 'common'),
    makeItem('工具集', 'projects'),
    makeItem('常用工具', 'projects'),
    makeItem('其他', 'common', '无关'),
  ];

  const result = searchIndexItems(items, '  工具  ', { pinyinMatcher: null });
  assert.equal(result.totalMatches, 6);
  assert.deepEqual(
    result.matchedItems.map((item) => item.title),
    ['工具', '工具大全', '工具集', '开发工具', '常用工具', '效率站']
  );
});

test('搜索排序：规范化后的标题完全相同视为精确命中', () => {
  const item = makeItem('  DOCS  ', 'common');
  assert.equal(normalizeSearchTerm('  DOCS  '), 'docs');
  assert.equal(rankSearchItem(item, 'docs', null), 0);
  assert.equal(rankSearchItem(item, 'doc', null), 1);
  assert.equal(rankSearchItem(makeItem('My Docs', 'common'), 'docs', null), 2);
});

test('搜索排序：全拼与首字母匹配且保持同级原序', () => {
  const matcher = loadPinyinMatcher();
  const items = [
    makeItem('问答社区', 'common', '知乎'),
    makeItem('知乎日报', 'common'),
    makeItem('我的知乎收藏', 'projects'),
    makeItem('知乎', 'projects'),
    makeItem('无关站点', 'common', '没有任何匹配'),
  ];

  const fullPinyin = searchIndexItems(items, 'zhihu', { pinyinMatcher: matcher });
  assert.equal(fullPinyin.totalMatches, 4);
  assert.deepEqual(
    fullPinyin.matchedItems.map((item) => item.title),
    ['知乎日报', '我的知乎收藏', '知乎', '问答社区']
  );

  const initialsItems = [
    makeItem('文档工具', 'common'),
    makeItem('文档中心', 'projects'),
    makeItem('工具手册', 'common'),
  ];
  const initials = searchIndexItems(initialsItems, 'wdgj', { pinyinMatcher: matcher });
  assert.equal(initials.totalMatches, 1);
  assert.equal(initials.matchedItems[0].title, '文档工具');

  const partialPinyin = searchIndexItems(initialsItems, 'wd', { pinyinMatcher: matcher });
  assert.deepEqual(
    partialPinyin.matchedItems.map((item) => item.title),
    ['文档工具', '文档中心']
  );
});

test('搜索排序：直接文字命中时跳过拼音判断', () => {
  const items = [
    makeItem('文档', 'common'),
    makeItem('文档工具', 'common'),
    makeItem('效率站', 'common', '文档导航'),
    makeItem('无关', 'common'),
    makeItem('知乎', 'common'),
  ];
  const pinyinInputs = [];
  const spyMatcher = {
    match: (input) => {
      pinyinInputs.push(input);
      return false;
    },
  };

  const result = searchIndexItems(items, '文档', { pinyinMatcher: spyMatcher });
  assert.equal(result.totalMatches, 3);
  assert.equal(pinyinInputs.length, 4, '仅对未直接文字命中的条目（标题与检索文本）调用拼音匹配');
  assert.ok(
    pinyinInputs.every((input) => input === '无关' || input === '知乎'),
    '直接文字命中项不应进入拼音匹配：' + JSON.stringify(pinyinInputs)
  );
});

test('搜索排序：空输入返回空结果', () => {
  const items = [makeItem('文档', 'common')];
  assert.deepEqual(searchIndexItems(items, ''), { totalMatches: 0, matchedItems: [] });
  assert.deepEqual(searchIndexItems(items, '   '), { totalMatches: 0, matchedItems: [] });
  assert.deepEqual(searchIndexItems([], '文档'), { totalMatches: 0, matchedItems: [] });
  assert.equal(normalizeSearchTerm(null), '');
  assert.equal(normalizeSearchTerm(undefined), '');
});

test('搜索排序：缺少 searchText 时回退到标题与描述', () => {
  const item = { title: '效率站', description: '文档导航', searchText: '' };
  assert.equal(rankSearchItem(item, '文档', null), 3);
});
