const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const highlightSearchTerm = require('../src/runtime/app/search/highlight.ts');
const { findTextHighlightRanges } = highlightSearchTerm;

test('搜索高亮：按字面量定位所有不重叠命中', () => {
  assert.deepEqual(findTextHighlightRanges('文档工具 文档', '文档'), [
    { start: 0, end: 1 },
    { start: 5, end: 6 },
  ]);
  assert.deepEqual(findTextHighlightRanges('Docs and docs', 'docs'), [
    { start: 0, end: 3 },
    { start: 9, end: 12 },
  ]);
  assert.deepEqual(findTextHighlightRanges('aaaa', 'aa'), [
    { start: 0, end: 1 },
    { start: 2, end: 3 },
  ]);
});

test('搜索高亮：正则元字符与 HTML 片段只按字面量匹配', () => {
  assert.deepEqual(findTextHighlightRanges('xa.b*y', 'a.b*'), [{ start: 1, end: 4 }]);
  assert.deepEqual(
    findTextHighlightRanges('前缀 <img src=x onerror=1> 后缀', '<img src=x onerror=1>'),
    [{ start: 3, end: 23 }]
  );
  assert.deepEqual(findTextHighlightRanges('前缀 <script>alert(1)</script> 后缀', '<script>'), [
    { start: 3, end: 10 },
  ]);
  assert.deepEqual(findTextHighlightRanges('文档', ''), []);
  assert.deepEqual(findTextHighlightRanges('', '文档'), []);
});

test('搜索高亮：高亮代码不使用 innerHTML 注入标题或描述', () => {
  const repoRoot = path.resolve(__dirname, '..');
  for (const relativePath of [
    'src/runtime/app/search/highlight.ts',
    'src/runtime/app/search/cards.ts',
  ]) {
    const content = fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
    for (const token of ['innerHTML', 'outerHTML', 'insertAdjacentHTML']) {
      assert.equal(
        content.includes(token),
        false,
        `${relativePath} 不应使用 ${token} 构造标题或描述`
      );
    }
  }
});
