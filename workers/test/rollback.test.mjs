import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackend } from './helpers.mjs';

test('一键回滚恢复历史快照并先备份当前内容', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  await app.request('POST', '/api/seed', { pages: [{ id: 'v1', label: '第一版' }] });
  await app.request('POST', '/api/seed?reset=1', { pages: [{ id: 'v2', label: '第二版' }] });

  const history = await app.request('GET', '/api/history');
  assert.equal(history.status, 200);
  assert.equal(history.data.length, 1);
  assert.equal(history.data[0].reason, 'seed-replace');

  const rollback = await app.request('POST', `/api/history/${history.data[0].id}/rollback`, {});
  assert.equal(rollback.status, 200, JSON.stringify(rollback.data));
  assert.equal(rollback.data.ok, true);
  // 本地未配置发布服务：内容已恢复，公开站未更新需明确告知。
  assert.equal(rollback.data.publish.wired, false);

  const state = await app.request('GET', '/api/state');
  assert.equal(state.data[0].id, 'v1');

  const after = await app.request('GET', '/api/history');
  assert.equal(after.data[0].reason, 'rollback-backup');
});

test('回滚不存在的历史快照返回 404', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  const rollback = await app.request('POST', '/api/history/999/rollback', {});
  assert.equal(rollback.status, 404);
});
