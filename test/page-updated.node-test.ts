const test = require('node:test');
const assert = require('node:assert/strict');

const { buildPageUpdatedView } = require('../src/lib/view-data/page-updated.ts');

test('页面更新时间：有效时间生成自然日期与可访问详情', () => {
  const localDate = new Date(2026, 11, 30, 14, 5);
  const view = buildPageUpdatedView({
    updatedAt: localDate.toISOString(),
    updatedAtSource: 'git',
  });

  assert.ok(view);
  assert.equal(view.label, '更新于 12 月 30 日');
  assert.equal(view.fullTime, '2026-12-30 14:05');
  assert.equal(view.iso, localDate.toISOString());
  assert.equal(view.sourceLabel, 'Git 提交记录');
});

test('页面更新时间：不同来源映射为中文说明，未知来源保留原值', () => {
  const updatedAt = new Date(2026, 0, 9, 8, 30).toISOString();

  assert.equal(
    buildPageUpdatedView({ updatedAt, updatedAtSource: 'mtime' }).sourceLabel,
    '文件修改时间'
  );
  assert.equal(buildPageUpdatedView({ updatedAt, updatedAtSource: 'D1' }).sourceLabel, '云端快照');
  assert.equal(
    buildPageUpdatedView({ updatedAt, updatedAtSource: 'manual' }).sourceLabel,
    'manual'
  );
  assert.equal(buildPageUpdatedView({ updatedAt }).sourceLabel, '');
});

test('页面更新时间：无可靠时间时省略', () => {
  assert.equal(buildPageUpdatedView(null), null);
  assert.equal(buildPageUpdatedView(undefined), null);
  assert.equal(buildPageUpdatedView({}), null);
  assert.equal(buildPageUpdatedView({ updatedAt: '' }), null);
  assert.equal(buildPageUpdatedView({ updatedAt: '   ' }), null);
  assert.equal(buildPageUpdatedView({ updatedAt: 'not-a-date', updatedAtSource: 'git' }), null);
  assert.equal(buildPageUpdatedView({ updatedAt: '2026-13-45', updatedAtSource: 'git' }), null);
});
