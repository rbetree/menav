import assert from 'node:assert/strict';
import { createBackend, BOOKMARK_HTML } from './helpers.mjs';
import { launchBrowser, openAdmin, seedSite, waitForToast } from './admin-browser-helpers.mjs';

const app = await createBackend();
const browser = await launchBrowser();
try {
  await seedSite(app, { title: '备份测试站点' }, [
    { id: 'home', label: '首页', categories: [{ label: 'A' }] },
    { id: 'other', label: '其他' },
  ]);
  const { page, errors, cspErrors } = await openAdmin(browser, app.url);
  await page.goto(app.url);
  await page.waitForSelector('.page-block');
  await page.locator('.side-link[data-action="data-page"]').click();
  await page.waitForFunction(() => !document.querySelector('#data-page').hidden);

  // 导入备份：未勾选确认不提交；失败后保留已选文件并可直接重试。
  await page.locator('[data-action="seed"]').click();
  await page.waitForSelector('#seed-form');
  const validBackup = {
    schemaVersion: 1,
    revision: 1,
    updatedAt: new Date().toISOString(),
    settings: { site: JSON.stringify({ title: '恢复后的标题' }) },
    pages: [
      { id: 'restored', label: '恢复页' },
      { id: 'restored2', label: '恢复页二' },
    ],
  };
  const invalidBackup = {
    schemaVersion: 1,
    pages: [{ id: '1bad', label: '旧标识' }],
  };
  // 旧备份预检：不支持的版本与损坏的 settings 在选择阶段就拦下。
  await page.locator('#seed-file').setInputFiles({
    name: 'old-version.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({ schemaVersion: 0, pages: [{ id: 'legacy', label: '旧版' }] })
    ),
  });
  await page.waitForSelector('#form-error:not([hidden])');
  assert.match(await page.locator('#form-error').textContent(), /不支持的备份版本/);
  assert.equal(await page.locator('#seed-preview').textContent(), '');
  await page.locator('#seed-form button[type="submit"]').click();
  await page.waitForFunction(() =>
    document.querySelector('#form-error').textContent.includes('请先选择有效的数据文件')
  );
  await page.locator('#seed-file').setInputFiles({
    name: 'broken-settings.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        settings: { site: '{bad' },
        pages: [{ id: 'legacy', label: '旧版' }],
      })
    ),
  });
  await page.waitForFunction(() =>
    document.querySelector('#form-error').textContent.includes('settings.site 不是有效 JSON')
  );
  // 缺少版本标记的种子格式给出提示但仍允许导入。
  await page.locator('#seed-file').setInputFiles({
    name: 'legacy-seed.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        settings: { site: JSON.stringify({ title: '旧标题' }) },
        pages: [{ id: 'legacy', label: '旧版' }],
      })
    ),
  });
  await page.waitForFunction(() =>
    document.querySelector('#seed-preview').textContent.includes('旧版或种子格式备份')
  );
  assert.match(await page.locator('#seed-preview').textContent(), /缺少版本标记/);
  await page.locator('#seed-file').setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(invalidBackup)),
  });
  await page.waitForFunction(() =>
    document.querySelector('#seed-preview').textContent.includes('1 个页面')
  );
  await page.locator('#seed-form button[type="submit"]').click();
  await page.waitForSelector('#form-error:not([hidden])');
  assert.match(await page.locator('#form-error').textContent(), /确认替换/);
  await page.locator('#f-reset').check();
  await page.locator('#seed-form button[type="submit"]').click();
  await page.waitForFunction(() =>
    document.querySelector('#form-error').textContent.includes('页面 id')
  );
  let state = await app.request('GET', '/api/state');
  assert.deepEqual(
    state.data.map((item) => item.id),
    ['home', 'other']
  );

  // 失败后重新选择有效文件，保留确认勾选后重试成功。
  await page.locator('#seed-file').setInputFiles({
    name: 'backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(validBackup)),
  });
  await page.waitForFunction(() =>
    document.querySelector('#seed-preview').textContent.includes('2 个页面')
  );
  assert.equal(await page.locator('#f-reset').isChecked(), true);
  await page.locator('#seed-form button[type="submit"]').click();
  await page.waitForFunction(
    () => !document.querySelector('#modal-overlay').classList.contains('open')
  );
  await waitForToast(page, '已导入 2 个页面');
  state = await app.request('GET', '/api/state');
  assert.deepEqual(
    state.data.map((item) => item.id),
    ['restored', 'restored2']
  );
  assert.equal(
    JSON.parse((await app.request('GET', '/api/settings')).data.site).title,
    '恢复后的标题'
  );

  // 跨标签 ETag 冲突：保留已选文件，载入最新后可重试成功。
  await page.locator('[data-action="seed"]').click();
  await page.waitForSelector('#seed-form');
  await page.locator('#seed-file').setInputFiles({
    name: 'backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(validBackup)),
  });
  await page.waitForFunction(() =>
    document.querySelector('#seed-preview').textContent.includes('2 个页面')
  );
  await page.locator('#f-reset').check();
  assert.equal((await app.request('POST', '/api/pages', { label: '其他窗口新增' })).status, 201);
  await page.locator('#seed-form button[type="submit"]').click();
  await page.waitForSelector('#form-error:not([hidden])');
  assert.match(await page.locator('#form-error').textContent(), /已在其他窗口更新/);
  assert.match(await page.locator('#seed-preview').textContent(), /2 个页面/);
  await page.locator('.conflict-retry').click();
  await page.waitForFunction(() => document.querySelector('#form-error').hidden);
  await page.locator('#seed-form button[type="submit"]').click();
  await page.waitForFunction(
    () => !document.querySelector('#modal-overlay').classList.contains('open')
  );
  await waitForToast(page, '已导入 2 个页面');
  assert.equal(
    await page.evaluate(() => document.querySelector('#modal-overlay').classList.contains('open')),
    false
  );

  // 书签导入：空提交提示，粘贴后导入并替换书签页。
  await page.locator('[data-action="import"]').click();
  await page.waitForSelector('#import-form');
  await page.locator('#import-form button[type="submit"]').click();
  await page.waitForSelector('#form-error:not([hidden])');
  assert.match(await page.locator('#form-error').textContent(), /请先粘贴书签 HTML/);
  await page.locator('#f-bookmark').fill(BOOKMARK_HTML);
  await page.locator('#import-form button[type="submit"]').click();
  await waitForToast(page, '已导入 1 个分类、1 个站点');
  state = await app.request('GET', '/api/state');
  const bookmarks = state.data.find((item) => item.id === 'bookmarks');
  assert.equal(bookmarks.categories[0].sites[0].name, 'Example');

  assert.deepEqual(errors, []);
  assert.deepEqual(cspErrors, []);
  console.log('管理台备份与导入回归通过：失败重试、ETag 冲突恢复与书签导入');
} finally {
  await browser.close();
  await app.dispose();
}
