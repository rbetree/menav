import assert from 'node:assert/strict';
import { createBackend } from './helpers.mjs';
import {
  WIRED_BINDINGS,
  createPagesMock,
  launchBrowser,
  openAdmin,
  seedSite,
  waitForToast,
} from './admin-browser-helpers.mjs';

const cf = createPagesMock();
const app = await createBackend({
  bindings: WIRED_BINDINGS,
  outboundService: (req) => cf.fetch(req),
});
const browser = await launchBrowser();
try {
  await seedSite(app, { title: '发布测试站点' }, [
    {
      id: 'home',
      label: '首页',
      categories: [{ label: 'A', sites: [{ name: 'One', url: 'https://example.com/1' }] }],
    },
  ]);
  const { page, errors, cspErrors } = await openAdmin(browser, app.url);
  await page.goto(app.url);
  await page.waitForSelector('.page-block');
  await page.waitForFunction(() =>
    document.querySelector('#publish-status').textContent.includes('有未发布的修改')
  );

  // 发布失败后重试：失败保留待发布内容，重新发布创建新构建并在核对后显示最新。
  cf.rejectNext = true;
  await page.locator('#btn-publish').click();
  await waitForToast(page, 'Pages API 请求失败');
  await page.waitForFunction(() =>
    document.querySelector('#publish-status').textContent.includes('发布失败')
  );
  assert.equal(cf.deployments.length, 0);
  const retryButton = page.locator('#publish-status [data-action="publish"]');
  assert.equal(await retryButton.count(), 1);
  assert.match(await retryButton.textContent(), /重新发布/);
  assert.doesNotMatch(await page.locator('#publish-status').textContent(), /已是最新/);

  await retryButton.click();
  await page.waitForFunction(() =>
    document.querySelector('#publish-status').textContent.includes('正在发布')
  );
  assert.equal(cf.deployments.length, 1);
  const first = cf.deployments[0];
  const firstSnapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(first.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(firstSnapshot.status, 200, JSON.stringify(firstSnapshot.data));
  cf.snapshots.set(first.id, firstSnapshot.data);
  cf.succeed(first.id);
  await page.locator('#btn-refresh').click();
  await page.waitForFunction(() =>
    document.querySelector('#publish-status').textContent.includes('已是最新')
  );
  let status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.publishedRevision, firstSnapshot.data.revision);
  assert.equal(status.data.pending, false);

  // 提交已受理但响应丢失：继续核对发布状态，不重复创建构建，核对前不显示已是最新。
  assert.equal(
    (await app.request('POST', '/api/pages', { label: '响应丢失后的修改' })).status,
    201
  );
  await page.locator('#btn-refresh').click();
  await page.waitForFunction(() =>
    document.querySelector('#publish-status').textContent.includes('有未发布的修改')
  );
  let rebuildPosts = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/api/rebuild')) rebuildPosts += 1;
  });
  await page.route('**/api/rebuild', async (route) => {
    await route.fetch();
    await route.abort('failed');
  });
  await page.locator('#btn-publish').click();
  await waitForToast(page, '发布请求结果未确认');
  await page.waitForFunction(() =>
    document.querySelector('#publish-status').textContent.includes('正在发布…')
  );
  assert.equal(rebuildPosts, 1);
  assert.equal(cf.deployments.length, 2);
  assert.doesNotMatch(await page.locator('#publish-status').textContent(), /已是最新/);
  await page.unroute('**/api/rebuild');
  const second = cf.deployments[1];
  const secondSnapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(second.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(secondSnapshot.status, 200, JSON.stringify(secondSnapshot.data));
  cf.snapshots.set(second.id, secondSnapshot.data);
  cf.succeed(second.id);
  await page.locator('#btn-refresh').click();
  await page.waitForFunction(() =>
    document.querySelector('#publish-status').textContent.includes('已是最新')
  );
  status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.publishedRevision, secondSnapshot.data.revision);
  assert.equal(status.data.pending, false);

  // 未经版本核对不能显示已是最新。
  await page.route('**/api/publish-status', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        wired: true,
        revision: 5,
        publishedRevision: 4,
        pending: false,
        job: { id: 'job-x', revision: 4, status: 'published' },
      }),
    })
  );
  await page.locator('#btn-refresh').click();
  await page.waitForFunction(() =>
    document.querySelector('#publish-status').textContent.includes('有未发布的修改')
  );
  assert.doesNotMatch(await page.locator('#publish-status').textContent(), /已是最新/);
  await page.unroute('**/api/publish-status');

  // 重复点击立即发布只产生一次请求。
  assert.equal((await app.request('POST', '/api/pages', { label: '重复点击' })).status, 201);
  await page.locator('#btn-refresh').click();
  await page.waitForFunction(() =>
    document.querySelector('#publish-status').textContent.includes('有未发布的修改')
  );
  const postsBefore = rebuildPosts;
  await page.route('**/api/rebuild', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    await route.continue();
  });
  const publishResponse = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().includes('/api/rebuild')
  );
  await page.evaluate(() => {
    const button = document.getElementById('btn-publish');
    const click = () => button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click();
    click();
  });
  await publishResponse;
  await page.waitForTimeout(300);
  assert.equal(rebuildPosts - postsBefore, 1);
  assert.equal(cf.deployments.length, 3);
  await page.unroute('**/api/rebuild');

  assert.deepEqual(errors, []);
  assert.deepEqual(cspErrors, []);
  console.log('管理台发布回归通过：失败重试、响应丢失核对、版本核对与重复点击拦截');
} finally {
  await browser.close();
  await app.dispose();
}
