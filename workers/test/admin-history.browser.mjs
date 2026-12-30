import assert from 'node:assert/strict';
import { createBackend } from './helpers.mjs';
import { launchBrowser, openAdmin, waitForToast } from './admin-browser-helpers.mjs';

const app = await createBackend();
const browser = await launchBrowser();
try {
  await app.request('POST', '/api/seed', {
    settings: { site: JSON.stringify({ title: '第一版' }) },
    pages: [{ id: 'v1', label: '第一版' }],
  });
  await app.request('POST', '/api/seed?reset=1', {
    settings: { site: JSON.stringify({ title: '第二版' }) },
    pages: [{ id: 'v2', label: '第二版' }],
  });
  const { page, errors, cspErrors } = await openAdmin(browser, app.url);
  await page.goto(app.url);
  await page.waitForSelector('.page-block');
  await page.locator('.side-link[data-action="data-page"]').click();
  await page.waitForSelector('#history-list [data-action="history-rollback"]');
  assert.match(await page.locator('#history-list').textContent(), /seed-replace/);

  // 一键回滚：确认后恢复旧快照，并刷新树与历史列表。
  await page.locator('#history-list [data-action="history-rollback"]').first().click();
  await page.waitForSelector('#confirm-btn');
  assert.match(await page.locator('#confirm-btn').textContent(), /确认回滚/);
  await page.locator('#confirm-btn').click();
  await waitForToast(page, '已恢复快照，发布服务未配置，公开站未更新');
  const state = await app.request('GET', '/api/state');
  assert.deepEqual(
    state.data.map((item) => item.id),
    ['v1']
  );
  assert.equal(JSON.parse((await app.request('GET', '/api/settings')).data.site).title, '第一版');
  await page.waitForFunction(() =>
    document.querySelector('#history-list').textContent.includes('rollback-backup')
  );

  // 跨标签 ETag 冲突：回滚失败不改当前内容，刷新后可重试成功。
  assert.equal((await app.request('POST', '/api/pages', { label: '其他窗口新增' })).status, 201);
  await page.locator('#history-list [data-action="history-rollback"]').first().click();
  await page.waitForSelector('#confirm-btn');
  await page.locator('#confirm-btn').click();
  await waitForToast(page, '回滚失败');
  assert.match([...(await page.locator('.toast').allTextContents())].join(' '), /已在其他窗口更新/);
  const unchanged = await app.request('GET', '/api/state');
  assert.equal(unchanged.data.length, 2);
  assert.equal(unchanged.data[0].id, 'v1');
  await page.locator('.side-link[data-action="show-tree"]').click();
  await page.locator('#btn-refresh').click();
  await page.waitForFunction(() => document.querySelectorAll('.page-block').length === 2);
  await page.locator('.side-link[data-action="data-page"]').click();
  await page.waitForSelector('#history-list [data-action="history-rollback"]');
  await page.locator('#history-list [data-action="history-rollback"]').last().click();
  await page.waitForSelector('#confirm-btn');
  await page.locator('#confirm-btn').click();
  await waitForToast(page, '已恢复快照，发布服务未配置，公开站未更新');
  const retried = await app.request('GET', '/api/state');
  assert.deepEqual(
    retried.data.map((item) => item.id),
    ['v1']
  );

  assert.deepEqual(errors, []);
  assert.deepEqual(cspErrors, []);
  console.log('管理台历史回归通过：一键回滚、ETag 冲突保留内容与刷新后重试');
} finally {
  await browser.close();
  await app.dispose();
}
