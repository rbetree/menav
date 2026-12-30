const test = require('node:test');
const assert = require('node:assert/strict');

const {
  categoryHasCards,
  orderHomeCategories,
  pageHasCards,
} = require('../src/lib/view-data/page-content.ts');

test('分类卡片检测：识别直接卡片与嵌套分组', () => {
  assert.equal(categoryHasCards(null), false);
  assert.equal(categoryHasCards({ name: '空', cards: [] }), false);
  assert.equal(categoryHasCards({ name: '有卡', cards: [{ title: 'A' }] }), true);
  assert.equal(
    categoryHasCards({
      name: '嵌套',
      cards: [],
      groups: [{ name: '组', cards: [{ title: 'B' }] }],
    }),
    true
  );
  assert.equal(
    categoryHasCards({
      name: '多层',
      cards: [],
      subcategories: [
        { name: '子', cards: [], subgroups: [{ name: '孙组', cards: [{ title: 'C' }] }] },
      ],
    }),
    true
  );
});

test('页面卡片检测：所有分类为空时返回 false', () => {
  assert.equal(pageHasCards([]), false);
  assert.equal(pageHasCards([{ name: '空', cards: [] }]), false);
  assert.equal(
    pageHasCards([
      { name: '空', cards: [] },
      { name: '有卡', cards: [{ title: 'A' }] },
    ]),
    true
  );
});

test('首页分类顺序：有置顶时置顶排首位，无置顶时首个可用分类排首位', () => {
  const a = { name: '常用', cards: [{ title: 'A' }] };
  const b = { name: '置顶', cards: [{ title: 'B' }] };
  const c = { name: '工具', cards: [{ title: 'C' }] };
  const empty = { name: '空分类', cards: [] };

  assert.deepEqual(
    orderHomeCategories([a, b, c]).map((category) => category.name),
    ['置顶', '常用', '工具']
  );
  assert.deepEqual(
    orderHomeCategories([b, a, c]).map((category) => category.name),
    ['置顶', '常用', '工具']
  );
  assert.deepEqual(
    orderHomeCategories([a, c]).map((category) => category.name),
    ['常用', '工具']
  );
  assert.deepEqual(
    orderHomeCategories([empty, a, c]).map((category) => category.name),
    ['常用', '空分类', '工具']
  );
  assert.deepEqual(
    orderHomeCategories([{ name: ' 置顶 ', cards: [] }, a]).map((category) => category.name),
    [' 置顶 ', '常用']
  );
});
