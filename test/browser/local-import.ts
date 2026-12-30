const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const yaml = require('js-yaml');
const { chromium } = require('playwright');
const { startPreviewServer } = require('../../src/lib/bookmarks/preview-server.ts');
const { createLogger, startTimer } = require('../../src/lib/logging/logger.ts');

const log = createLogger('browser-local-import');

const CURRENT_BOOKMARKS_YML = `title: 我的书签
subtitle: 当前配置
template: bookmarks
categories:
  - name: 工具
    icon: fas fa-tools
    sites:
      - name: 已有
        url: https://existing.example.com/
        icon: fas fa-link
        description: 保留描述
      - name: 冲突
        url: https://conflict.example.com/old
        icon: fas fa-link
        description: 旧
  - name: 其他
    sites:
      - name: 其他站
        url: https://other.example.com/
`;

const CURRENT_SITE_YML = `title: User
navigation:
  - name: 首页
    id: common
`;

const SAMPLE_HTML = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
  <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><A HREF="https://root.example.com/?r=1#top">根书签</A>
    <DT><H3>工具</H3>
    <DL><p>
      <DT><A HREF="https://existing.example.com/">已有</A>
      <DT><A HREF="https://conflict.example.com/new">冲突</A>
      <DT><A HREF="https://dup.example.com/p?q=1#frag">重复一</A>
      <DT><A HREF="javascript:alert(1)">危险</A>
      <DT><A HREF="https://empty-name.example.com/">   </A>
    </DL><p>
    <DT><H3>资料</H3>
    <DL><p>
      <DT><A HREF="https://dup.example.com/p?q=1#frag">重复二</A>
      <DT><A HREF="https://dup.example.com/p?q=2#frag">不同查询</A>
      <DT><A HREF="https://dup.example.com/p?q=1#frag2">不同片段</A>
    </DL><p>
    <DT><H3>深层</H3>
    <DL><p>
      <DT><H3>层2</H3>
      <DL><p>
        <DT><H3>层3</H3>
        <DL><p>
          <DT><H3>层4</H3>
          <DL><p>
            <DT><H3>层5</H3>
            <DL><p></DL><p>
          </DL><p>
        </DL><p>
      </DL><p>
    </DL><p>
  </DL><p>
</DL><p>
`;

function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i];
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parseZip(bytes) {
  const buffer = Buffer.from(bytes);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, 'ZIP 缺少 EOCD');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = {};
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const crc = buffer.readUInt32LE(offset + 16);
    const size = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = buffer.subarray(dataStart, dataStart + size);
    assert.equal(crc32(data), crc, `${name} CRC 不一致`);
    entries[name] = data.toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function writeRepoFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(root, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
}

async function waitForDiffSummary(page, expected) {
  await page.waitForFunction(
    (exp) => {
      const el = document.querySelector('[data-testid="diff-summary"]');
      if (!el) return false;
      return Object.entries(exp).every(
        ([key, value]) => Number(el.getAttribute(`data-${key}`)) === value
      );
    },
    expected,
    { timeout: 5000 }
  );
}

async function waitForMessage(page, text) {
  await page.waitForFunction(
    (expected) => {
      const el = document.querySelector('[data-testid="message"]');
      return Boolean(el && (el.textContent || '').includes(expected));
    },
    text,
    { timeout: 5000 }
  );
}

async function main() {
  const elapsedMs = startTimer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-browser-import-'));
  const repoRoot = path.join(tmpDir, 'repo');
  const originalBookmarks = CURRENT_BOOKMARKS_YML;
  const originalSite = CURRENT_SITE_YML;
  writeRepoFiles(repoRoot, {
    'config/user/site.yml': CURRENT_SITE_YML,
    'config/user/pages/bookmarks.yml': CURRENT_BOOKMARKS_YML,
    'config/user/pages/common.yml': 'title: 首页\ncategories: []\n',
  });
  const fixturePath = path.join(tmpDir, 'export.html');
  fs.writeFileSync(fixturePath, SAMPLE_HTML, 'utf8');
  const hugePath = path.join(tmpDir, 'huge.html');
  fs.writeFileSync(hugePath, 'a'.repeat(8_000_001), 'utf8');
  const malformedPath = path.join(tmpDir, 'bad.html');
  fs.writeFileSync(malformedPath, '<html><body>not bookmarks</body></html>', 'utf8');

  let started;
  let browser;
  try {
    started = await startPreviewServer({ rootDir: repoRoot, port: 0 });
    const origin = new URL(started.url).origin;
    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
        : {}),
    });
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    const requests = [];
    const externalAttempts = [];
    const consoleErrors = [];
    const pageErrors = [];
    let delayWorker = false;
    page.on('request', (request) => requests.push(request.url()));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await context.route('**/*', async (route) => {
      const requestUrl = route.request().url();
      if (
        !requestUrl.startsWith(origin) &&
        !requestUrl.startsWith('blob:') &&
        !requestUrl.startsWith('data:')
      ) {
        externalAttempts.push(requestUrl);
        return route.abort();
      }
      if (delayWorker && requestUrl.endsWith('/assets/worker.js')) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      return route.continue();
    });

    await page.goto(started.url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#app[data-ready="true"]', { timeout: 5000 });

    // 超大输入限制
    await page.setInputFiles('input[data-testid="file-input"]', hugePath);
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="parse-error"]')?.textContent || '').includes(
          '超过上限'
        ),
      null,
      { timeout: 5000 }
    );
    assert.equal(await page.locator('[data-testid="parse-summary"]').count(), 0);

    // 畸形输入限制
    await page.setInputFiles('input[data-testid="file-input"]', malformedPath);
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="parse-error"]')?.textContent || '').includes(
          '未解析出有效书签'
        ),
      null,
      { timeout: 5000 }
    );

    // 可取消：延迟 worker 脚本加载，解析中点击取消
    delayWorker = true;
    await page.setInputFiles('input[data-testid="file-input"]', fixturePath);
    await page.waitForSelector('[data-testid="cancel-parse"]', { timeout: 4000 });
    await page.click('[data-testid="cancel-parse"]');
    await waitForMessage(page, '已取消解析');
    assert.equal(await page.locator('[data-testid="parse-summary"]').count(), 0);
    delayWorker = false;

    // 正常解析
    await page.setInputFiles('input[data-testid="file-input"]', fixturePath);
    await page.waitForSelector('[data-testid="parse-summary"]', { timeout: 8000 });
    const summary = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="parse-summary"]');
      return {
        valid: el?.getAttribute('data-valid'),
        skipped: el?.getAttribute('data-skipped'),
        truncated: el?.getAttribute('data-truncated'),
      };
    });
    assert.deepEqual(summary, { valid: '7', skipped: '2', truncated: '1' });

    const invalidReasons = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="invalid-entry"]')].map((el) =>
        el.getAttribute('data-reason')
      )
    );
    assert.deepEqual(invalidReasons.sort(), ['empty-name', 'unsafe-url']);

    // 目录勾选
    const folderPaths = await page.evaluate(() =>
      [...document.querySelectorAll('input[data-testid="folder-checkbox"]')].map((el) =>
        el.getAttribute('data-folder-path')
      )
    );
    assert.deepEqual(folderPaths, ['根目录书签', '工具', '资料']);

    // 重复项展示文件夹与完整 URL（含查询参数与片段）
    const duplicateState = await page.evaluate(() => {
      const group = document.querySelector('[data-testid="duplicate-group"]');
      return {
        count: document.querySelectorAll('[data-testid="duplicate-group"]').length,
        url: group?.getAttribute('data-url') || '',
        crossFolder: group?.getAttribute('data-cross-folder') || '',
        text: group?.textContent || '',
        checked: group?.querySelector('input[data-testid="duplicate-option"]:checked')?.value || '',
        firstOptionValue:
          group?.querySelector('input[data-testid="duplicate-option"]')?.getAttribute('value') ||
          '',
      };
    });
    assert.equal(duplicateState.count, 1);
    assert.equal(duplicateState.url, 'https://dup.example.com/p?q=1#frag');
    assert.equal(duplicateState.crossFolder, 'true');
    assert.ok(duplicateState.text.includes('工具'));
    assert.ok(duplicateState.text.includes('资料'));
    assert.ok(duplicateState.text.includes('https://dup.example.com/p?q=1#frag'));
    assert.equal(duplicateState.checked, duplicateState.firstOptionValue, '默认保留第 1 条');

    // 默认合并差异：新增 4、忽略 3、替换 0
    await waitForDiffSummary(page, { add: 4, replace: 0, ignore: 3, keep: 0, remove: 0 });

    // 允许替换同名书签
    await page.locator('[data-testid="allow-replace"]').check();
    await waitForDiffSummary(page, { add: 4, replace: 1, ignore: 2, keep: 0, remove: 0 });
    await page.locator('[data-testid="allow-replace"]').uncheck();
    await waitForDiffSummary(page, { add: 4, replace: 0, ignore: 3, keep: 0, remove: 0 });

    // 替换整个书签页
    await page.locator('[data-testid="mode-replace"]').check();
    await waitForDiffSummary(page, { add: 4, replace: 1, ignore: 1, keep: 1, remove: 2 });
    assert.equal(await page.locator('[data-testid="replace-warning"]').count(), 1);
    assert.equal(await page.locator('[data-testid="removed-entry"]').count(), 2);
    await page.locator('[data-testid="mode-merge"]').check();
    await waitForDiffSummary(page, { add: 4, replace: 0, ignore: 3, keep: 0, remove: 0 });

    // 重复项选择：全部保留，再改为保留第 2 条
    const duplicateOptions = page.locator(
      '[data-testid="duplicate-group"] input[data-testid="duplicate-option"]'
    );
    assert.equal(await duplicateOptions.count(), 3);
    await duplicateOptions.nth(2).check();
    await waitForDiffSummary(page, { add: 5, replace: 0, ignore: 2, keep: 0, remove: 0 });
    await duplicateOptions.nth(1).check();
    await waitForDiffSummary(page, { add: 4, replace: 0, ignore: 3, keep: 0, remove: 0 });

    // 勾选/取消目录
    const docsCheckbox = page.locator(
      'input[data-testid="folder-checkbox"][data-folder-path="资料"]'
    );
    await docsCheckbox.uncheck();
    await waitForDiffSummary(page, { add: 2, replace: 0, ignore: 5, keep: 0, remove: 0 });
    await docsCheckbox.check();
    await waitForDiffSummary(page, { add: 4, replace: 0, ignore: 3, keep: 0, remove: 0 });

    // 页面内撤销选择（重置选择）
    await page.locator('[data-testid="allow-replace"]').check();
    await docsCheckbox.uncheck();
    await page.click('[data-testid="reset-choices"]');
    await waitForDiffSummary(page, { add: 4, replace: 0, ignore: 3, keep: 0, remove: 0 });
    assert.equal(await page.locator('[data-testid="allow-replace"]').isChecked(), false);
    assert.equal(await docsCheckbox.isChecked(), true);

    // 下载 YAML
    const yamlPath = path.join(tmpDir, 'bookmarks.yml');
    const [yamlDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('[data-testid="download-yaml"]'),
    ]);
    await yamlDownload.saveAs(yamlPath);
    const exportedYaml = fs.readFileSync(yamlPath, 'utf8');
    const parsedYaml = yaml.load(exportedYaml);
    assert.equal(parsedYaml.title, '我的书签');
    assert.equal(parsedYaml.subtitle, '当前配置');
    assert.equal(parsedYaml.template, 'bookmarks');
    const outputUrls = [];
    const walkCategories = (categories) => {
      for (const category of categories || []) {
        for (const site of category.sites || []) outputUrls.push(site.url);
        walkCategories(category.subcategories);
        walkCategories(category.groups);
        walkCategories(category.subgroups);
      }
    };
    walkCategories(parsedYaml.categories);
    assert.ok(outputUrls.includes('https://root.example.com/?r=1#top'));
    assert.ok(outputUrls.includes('https://dup.example.com/p?q=2#frag'));
    assert.ok(outputUrls.includes('https://dup.example.com/p?q=1#frag2'));
    assert.ok(outputUrls.includes('https://conflict.example.com/old'), '默认合并保留原冲突地址');
    assert.ok(!outputUrls.includes('https://conflict.example.com/new'));
    assert.ok(outputUrls.includes('https://other.example.com/'));
    assert.equal(
      outputUrls.filter((url) => url === 'https://dup.example.com/p?q=1#frag').length,
      1
    );

    // 下载配置包
    const zipPath = path.join(tmpDir, 'package.zip');
    const [zipDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('[data-testid="download-package"]'),
    ]);
    await zipDownload.saveAs(zipPath);
    const entries = parseZip(fs.readFileSync(zipPath));
    assert.equal(entries['config/user/pages/bookmarks.yml'], exportedYaml);
    assert.match(entries['config/user/site.yml'], /id: bookmarks/);
    assert.ok(entries['config/user/pages/common.yml']);
    assert.match(entries['README.txt'], /未向任何外部地址发送/);
    const resultJson = JSON.parse(entries['import-result.json']);
    assert.equal(resultJson.schemaVersion, 1);
    assert.equal(resultJson.status, 'succeeded');
    assert.deepEqual(resultJson.counts, { valid: 7, skipped: 2, truncated: 1 });
    assert.deepEqual(resultJson.changedFiles, [
      'config/user/pages/bookmarks.yml',
      'config/user/site.yml',
    ]);

    // 备份
    await page.click('[data-testid="backup-button"]');
    await waitForMessage(page, '已备份当前配置');
    assert.equal(await page.locator('[data-testid="backup-item"]').count(), 1);
    assert.equal(fs.existsSync(path.join(repoRoot, 'dev/bookmark-import-backups')), true);

    // 应用到本地配置
    await page.click('[data-testid="apply-button"]');
    await waitForMessage(page, '已应用到本地配置');
    const bookmarksPath = path.join(repoRoot, 'config/user/pages/bookmarks.yml');
    const sitePath = path.join(repoRoot, 'config/user/site.yml');
    assert.equal(fs.readFileSync(bookmarksPath, 'utf8'), exportedYaml);
    assert.match(fs.readFileSync(sitePath, 'utf8'), /id: bookmarks/);
    assert.equal(await page.locator('[data-testid="backup-item"]').count(), 2);

    // 撤销上次应用
    await page.click('[data-testid="undo-button"]');
    await waitForMessage(page, '已撤销备份');
    assert.equal(fs.readFileSync(bookmarksPath, 'utf8'), originalBookmarks);
    assert.equal(fs.readFileSync(sitePath, 'utf8'), originalSite);
    const backupText = await page.locator('[data-testid="backup-list"]').textContent();
    assert.ok((backupText || '').includes('已撤销'));

    // 无外发请求证明
    assert.deepEqual(externalAttempts, [], '不应尝试访问任何外部地址');
    const nonLocalRequests = requests.filter(
      (url) => !url.startsWith(origin) && !url.startsWith('blob:') && !url.startsWith('data:')
    );
    assert.deepEqual(nonLocalRequests, [], '所有浏览器请求都应指向本机服务');
    const leakedDomains = requests.filter((url) =>
      /example\.com|github\.com|googleapis|gstatic|zeoseven|favicon\.(ico|png)/i.test(url)
    );
    assert.deepEqual(leakedDomains, [], '不应预取书签域名或 favicon');
    assert.ok(
      requests.some((url) => url.endsWith('/assets/worker.js')),
      '解析应通过同源 Worker 脚本执行'
    );

    assert.deepEqual(pageErrors, [], '页面不应产生未捕获异常');
    assert.deepEqual(consoleErrors, [], '控制台不应输出 error');
    log.ok('完成', { ms: elapsedMs(), requests: requests.length });
    await context.close();
  } finally {
    if (browser) await browser.close();
    if (started) await started.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    log.error('失败', { message: error && error.message ? error.message : String(error) });
    if (error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  });
}
