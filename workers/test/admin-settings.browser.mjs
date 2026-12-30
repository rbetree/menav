import assert from 'node:assert/strict';
import { createBackend } from './helpers.mjs';
import { launchBrowser, openAdmin, waitForToast } from './admin-browser-helpers.mjs';

const app = await createBackend();
const browser = await launchBrowser();
try {
  const site = {
    title: '设置往返站点',
    author: '测试作者',
    description: '站点说明',
    footer: '页脚文字',
    theme: { mode: 'light' },
    fonts: {
      source: 'css',
      cssUrl: './assets/fonts/wenkai/style.css',
      family: 'LXGW WenKai, system-ui, sans-serif',
      weight: 'normal',
      preload: true,
    },
    icons: { mode: 'favicon', region: 'cn' },
    profile: { title: '首页标题', subtitle: '首页副标题' },
    security: { allowedSchemes: ['https', 'http', 'mailto'] },
    rss: {
      enabled: true,
      articles: { perSite: 5, total: 20, summaryMaxLength: 120 },
      fetch: { timeoutMs: 8000 },
    },
    github: { username: 'tester', heatmapColor: '4f8ff7' },
    social: [{ name: 'GitHub', url: 'https://github.com/tester', icon: 'fab fa-github' }],
  };
  const seeded = await app.request('POST', '/api/seed?reset=1', {
    settings: {
      site: JSON.stringify(site),
      assets: JSON.stringify({ 'assets/logo.svg': Buffer.from('<svg/>').toString('base64') }),
    },
    pages: [{ id: 'home', label: '首页' }],
  });
  assert.equal(seeded.status, 200, JSON.stringify(seeded.data));

  const { page, errors, cspErrors } = await openAdmin(browser, app.url);
  await page.goto(app.url);
  await page.waitForSelector('.page-block');
  await page.locator('.side-link[data-action="open-site-config"]').click();
  await page.waitForSelector('#site-config-form');
  assert.equal(await page.locator('#f-sc-fonts-source').inputValue(), 'css');
  assert.equal(
    await page.locator('#f-sc-fonts-css-url').inputValue(),
    './assets/fonts/wenkai/style.css'
  );
  assert.equal(
    await page.locator('#f-sc-fonts-family').inputValue(),
    'LXGW WenKai, system-ui, sans-serif'
  );
  assert.equal(await page.locator('#f-sc-fonts-weight').inputValue(), 'normal');
  assert.equal(await page.locator('#f-sc-fonts-preload').isChecked(), true);

  // 修改字体字段并保存，有效字体配置完整往返且其他字段保留。
  await page.locator('#f-sc-fonts-family').fill('LXGW WenKai, sans-serif');
  await page.locator('#f-sc-fonts-weight').fill('bold');
  await page.locator('label[for="f-sc-fonts-preload"]').click();
  assert.equal(await page.locator('#f-sc-fonts-preload').isChecked(), false);
  await page.locator('[data-action="save-site-config"]').click();
  await waitForToast(page, '站点设置已保存');
  const saved = JSON.parse((await app.request('GET', '/api/settings')).data.site);
  assert.deepEqual(saved.fonts, {
    source: 'css',
    cssUrl: './assets/fonts/wenkai/style.css',
    family: 'LXGW WenKai, sans-serif',
    weight: 'bold',
    preload: false,
  });
  assert.equal(saved.title, '设置往返站点');
  assert.equal(saved.footer, '页脚文字');
  assert.equal(saved.rss.enabled, true);
  assert.deepEqual(saved.rss.articles, { perSite: 5, total: 20, summaryMaxLength: 120 });
  assert.equal(saved.rss.fetch.timeoutMs, 8000);
  assert.deepEqual(saved.security, { allowedSchemes: ['https', 'http', 'mailto'] });
  assert.equal(saved.github.heatmapColor, '4f8ff7');
  assert.deepEqual(saved.social, site.social);

  // 重新打开设置页显示保存后的字体值。
  await page.locator('.side-link[data-action="open-site-config"]').click();
  await page.waitForFunction(
    () => document.querySelector('#f-sc-fonts-family')?.value === 'LXGW WenKai, sans-serif'
  );
  assert.equal(await page.locator('#f-sc-fonts-preload').isChecked(), false);

  // 重复提交只发送一次保存请求。
  let putCount = 0;
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().includes('/api/settings/site')) putCount += 1;
  });
  await page.route('**/api/settings/site', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  const savedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().includes('/api/settings/site')
  );
  await page.evaluate(() => {
    const form = document.getElementById('site-config-form');
    form.requestSubmit();
    form.requestSubmit();
  });
  await savedResponse;
  await page.waitForTimeout(300);
  assert.equal(putCount, 1);
  await page.unroute('**/api/settings/site');

  // 保存失败后再试：已填内容保留，恢复后重新保存成功。
  await page.locator('#f-sc-footer').fill('失败后重试的页脚');
  await page.route('**/api/settings/site', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: false,
        error: 'internal_error',
        detail: '服务暂时不可用，请稍后重试',
      }),
    })
  );
  await page.locator('[data-action="save-site-config"]').click();
  await page.waitForSelector('#form-error:not([hidden])');
  assert.match(await page.locator('#form-error').textContent(), /服务暂时不可用/);
  assert.equal(await page.locator('#f-sc-footer').inputValue(), '失败后重试的页脚');
  await page.unroute('**/api/settings/site');
  const retryResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().includes('/api/settings/site')
  );
  await page.locator('[data-action="save-site-config"]').click();
  assert.equal((await retryResponse).status(), 200);
  await page.waitForFunction(() => document.querySelector('#form-error').hidden);
  let current = JSON.parse((await app.request('GET', '/api/settings')).data.site);
  assert.equal(current.footer, '失败后重试的页脚');

  // 跨标签 ETag 冲突：保留已填内容，载入最新后再次保存成功。
  const settingsRes = await app.request('GET', '/api/settings');
  const etag = settingsRes.headers.get('etag');
  assert.ok(etag);
  assert.equal(
    (
      await app.request(
        'PUT',
        '/api/settings/site',
        { og: { type: 'website' } },
        { 'if-match': etag }
      )
    ).status,
    200
  );
  await page.locator('#f-sc-fonts-weight').fill('700');
  const conflictResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().includes('/api/settings/site')
  );
  await page.locator('[data-action="save-site-config"]').click();
  assert.equal((await conflictResponse).status(), 409);
  await page.waitForSelector('#form-error:not([hidden])');
  assert.match(await page.locator('#form-error').textContent(), /已在其他窗口更新/);
  assert.equal(await page.locator('#f-sc-fonts-weight').inputValue(), '700');
  await page.locator('.conflict-retry').click();
  await page.waitForFunction(() => document.querySelector('#form-error').hidden);
  const retriedSave = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().includes('/api/settings/site')
  );
  await page.locator('[data-action="save-site-config"]').click();
  assert.equal((await retriedSave).status(), 200);
  await page.waitForFunction(() => document.querySelector('#form-error').hidden);
  current = JSON.parse((await app.request('GET', '/api/settings')).data.site);
  assert.equal(current.fonts.weight, '700');
  assert.deepEqual(current.og, { type: 'website' });

  assert.deepEqual(errors, []);
  assert.deepEqual(cspErrors, []);
  console.log('管理台设置回归通过：有效字体配置往返、失败重试、ETag 冲突恢复与重复提交拦截');
} finally {
  await browser.close();
  await app.dispose();
}
