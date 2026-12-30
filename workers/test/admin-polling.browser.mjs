import assert from 'node:assert/strict';
import { createBackend } from './helpers.mjs';
import {
  WIRED_BINDINGS,
  createPagesMock,
  launchBrowser,
  openAdmin,
  seedSite,
} from './admin-browser-helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check, timeout = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error('等待条件超时');
}

const cf = createPagesMock();
const app = await createBackend({
  bindings: WIRED_BINDINGS,
  outboundService: (req) => cf.fetch(req),
});
const browser = await launchBrowser();
try {
  await seedSite(app, { title: '轮询测试' }, [{ id: 'home', label: '首页' }]);
  const { page, errors, cspErrors } = await openAdmin(browser, app.url);
  await page.clock.install();
  let statusRequests = 0;
  page.on('request', (request) => {
    if (request.method() === 'GET' && request.url().includes('/api/publish-status')) {
      statusRequests += 1;
    }
  });
  await page.goto(app.url);
  await waitUntil(() => page.evaluate(() => Boolean(document.querySelector('.page-block'))));

  // 触发发布进入构建中，页面管理下按时钟推进继续轮询。
  await page.evaluate(() => document.getElementById('btn-publish').click());
  await waitUntil(() =>
    page.evaluate(() => document.querySelector('#publish-status').textContent.includes('正在发布'))
  );
  assert.equal(cf.deployments.length, 1);
  const beforeActive = statusRequests;
  await page.clock.runFor(10000);
  await waitUntil(async () => statusRequests > beforeActive);

  // 切到数据页后停止轮询。
  await page.evaluate(() => document.querySelector('.side-link[data-action="data-page"]').click());
  await waitUntil(() => page.evaluate(() => !document.querySelector('#data-page').hidden));
  const afterSwitch = statusRequests;
  await page.clock.runFor(120000);
  await sleep(500);
  assert.equal(statusRequests, afterSwitch);

  // 回到页面管理后恢复轮询并立即核对。
  await page.evaluate(() => document.querySelector('.side-link[data-action="show-tree"]').click());
  await waitUntil(async () => statusRequests > afterSwitch);

  // 标签页隐藏时同样暂停轮询，恢复可见后再核对。
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const afterHidden = statusRequests;
  await page.clock.runFor(120000);
  await sleep(500);
  assert.equal(statusRequests, afterHidden);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitUntil(async () => statusRequests > afterHidden);

  assert.deepEqual(errors, []);
  assert.deepEqual(cspErrors, []);
  console.log('管理台轮询回归通过：构建中轮询、切页与隐藏标签页停止并在恢复后核对');
} finally {
  await browser.close();
  await app.dispose();
}
