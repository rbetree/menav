const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const {
  POSTER_LOGO_SPRITE,
  SITE_ICON_BY_HOST,
  applyPosterDemoConfig,
  applyPosterSiteIconMapping,
  buildPosterSheetHtml,
  readImageSize,
  renderPosterLogoSvg,
  resolvePosterIconDir,
  resolvePosterSiteIconFile,
  resolveSiteIconId,
} = require('../scripts/lib/poster.ts');

const repoRoot = path.resolve(__dirname, '..');
const iconDir = resolvePosterIconDir(repoRoot);

test('海报图标：底部标志与站点映射引用的本地图标都存在', () => {
  const ids = new Set(Object.values(SITE_ICON_BY_HOST));
  POSTER_LOGO_SPRITE.forEach((entry) => {
    if (entry.kind === 'icon') ids.add(entry.id);
  });
  assert.ok(ids.size > 0);
  ids.forEach((id) => {
    const fileName = resolvePosterSiteIconFile(id, iconDir);
    const filePath = path.join(iconDir, fileName);
    assert.ok(fs.existsSync(filePath), `缺少海报图标：${fileName}`);
    if (fileName.endsWith('.svg')) {
      const svg = fs.readFileSync(filePath, 'utf8');
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
    } else {
      const png = fs.readFileSync(filePath);
      assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      assert.deepEqual(readImageSize(filePath), { width: 32, height: 32 });
    }
  });
});

test('海报图标：单色标志按海报底色反相，彩色标志保持原色', () => {
  const githubDay = renderPosterLogoSvg('github-icon', false, iconDir);
  const githubNight = renderPosterLogoSvg('github-icon', true, iconDir);
  assert.match(githubDay, /fill="#161614"/);
  assert.doesNotMatch(githubDay, /fill="#ffffff"/);
  assert.match(githubNight, /fill="#ffffff"/);
  assert.doesNotMatch(githubNight, /fill="#161614"/);

  const vercelDay = renderPosterLogoSvg('vercel-icon', false, iconDir);
  const vercelNight = renderPosterLogoSvg('vercel-icon', true, iconDir);
  assert.doesNotMatch(vercelDay, /fill="#ffffff"/);
  assert.match(vercelNight, /<svg fill="#ffffff"/);

  const astroDay = renderPosterLogoSvg('astro-icon', false, iconDir);
  const astroNight = renderPosterLogoSvg('astro-icon', true, iconDir);
  assert.match(astroDay, /fill="#17191e"/);
  assert.doesNotMatch(astroDay, /fill="#fff"/);
  assert.match(astroNight, /fill="#fff"/);

  assert.equal(
    renderPosterLogoSvg('nodejs-icon-alt', false, iconDir),
    renderPosterLogoSvg('nodejs-icon-alt', true, iconDir)
  );
});

test('海报演示配置：置顶 10 项，Menav 规范为 MeNav 并补 Notion', () => {
  const commonPath = path.join(repoRoot, 'config', '_default', 'pages', 'common.yml');
  const patched = applyPosterDemoConfig(fs.readFileSync(commonPath, 'utf8'));
  const doc = yaml.load(patched) as {
    categories: Array<{ name: string; sites?: Array<{ name: string; description?: string }> }>;
  };
  const pinned = doc.categories.find((category) => category.name === '置顶');
  assert.ok(pinned && Array.isArray(pinned.sites));
  assert.equal(pinned.sites.length, 10);
  assert.ok(pinned.sites.some((site) => site.name === 'MeNav'));
  assert.ok(!pinned.sites.some((site) => site.name === 'Menav'));
  const notion = pinned.sites.find((site) => site.name === 'Notion');
  assert.ok(notion);
  assert.equal(notion?.description, '笔记与知识管理');
  assert.equal(doc.categories.length, 5);

  // 对已补齐的演示配置再次应用应保持幂等
  const reapplied = yaml.load(applyPosterDemoConfig(patched)) as typeof doc;
  const repinned = reapplied.categories.find((category) => category.name === '置顶');
  assert.equal(repinned?.sites?.length, 10);
  assert.equal(repinned?.sites?.filter((site) => site.name === 'Notion').length, 1);
});

test('海报站点图标：按 favicon 请求的站点域名映射本地图标', () => {
  assert.equal(resolveSiteIconId('https://www.google.com'), 'google-icon');
  assert.equal(resolveSiteIconId('https://www.figma.com'), 'figma');
  assert.equal(resolveSiteIconId('https://www.adobe.com/products/xd.html'), 'adobe-xd');
  assert.equal(resolveSiteIconId('https://www.github.com'), 'github-favicon');
  assert.equal(resolveSiteIconId('https://chat.openai.com'), 'openai-favicon');
  assert.equal(resolveSiteIconId('https://www.canva.com'), null);
  assert.equal(resolveSiteIconId('not-a-url'), null);
  // 底部品牌条仍使用 SVG 标志，不受站点 favicon 资源替换影响
  assert.equal(resolvePosterSiteIconFile('github-icon', iconDir), 'github-icon.svg');
});

test('海报站点图标映射：仅替换 GitHub/OpenAI 为真实 favicon，其余保持原规则', () => {
  const commonPath = path.join(repoRoot, 'config', '_default', 'pages', 'common.yml');
  const patched = applyPosterSiteIconMapping(
    applyPosterDemoConfig(fs.readFileSync(commonPath, 'utf8')),
    iconDir
  );
  const doc = yaml.load(patched) as {
    categories: Array<{
      name: string;
      sites?: Array<{ name: string; faviconUrl?: string; forceIconMode?: string }>;
    }>;
  };
  const pinned = doc.categories.find((category) => category.name === '置顶');
  assert.ok(pinned?.sites);
  const byName = (name: string) => pinned.sites?.find((site) => site.name === name);
  assert.equal(byName('GitHub')?.faviconUrl, 'assets/poster/logos/github-favicon.png');
  assert.equal(byName('ChatGPT')?.faviconUrl, 'assets/poster/logos/openai-favicon.png');
  assert.equal(byName('Google')?.faviconUrl, 'assets/poster/logos/google-icon.svg');
  assert.equal(byName('MeNav')?.faviconUrl, 'assets/menav.svg');
  assert.equal(pinned.sites?.length, 10);

  const learning = doc.categories.find((category) => category.name === '学习资源');
  const bilibili = learning?.sites?.find((site) => site.name === '哔哩哔哩');
  assert.equal(bilibili?.forceIconMode, 'manual');

  const bookmarksPath = path.join(repoRoot, 'config', '_default', 'pages', 'bookmarks.yml');
  const bookmarks = yaml.load(
    applyPosterSiteIconMapping(fs.readFileSync(bookmarksPath, 'utf8'), iconDir)
  ) as {
    categories: Array<{
      subcategories?: Array<{ groups?: Array<{ sites?: Array<Record<string, unknown>> }> }>;
      groups?: Array<{ sites?: Array<Record<string, unknown>> }>;
    }>;
  };
  const design = bookmarks.categories.find((category) => category.name === '设计资源');
  const designSites = [
    ...(design?.groups || []).flatMap((group) => group.sites || []),
    ...(design?.subcategories || []).flatMap((sub) =>
      (sub.groups || []).flatMap((group) => group.sites || [])
    ),
  ];
  const site = (name: string) => designSites.find((item) => item.name === name);
  assert.equal(site('Figma')?.faviconUrl, 'assets/poster/logos/figma.svg');
  assert.equal(site('Ant Design')?.forceIconMode, 'manual');
  assert.equal(site('Ant Design')?.faviconUrl, undefined);
  assert.equal(site('Material Design')?.forceIconMode, 'manual');
});

test('海报合成模板：保留设备几何与图标分组，画面外无文案', () => {
  const png = 'data:image/png;base64,AAAA';
  const lightHtml = buildPosterSheetHtml({
    night: false,
    desktopPng: png,
    mobilePng: png,
    iconDir,
  });
  const darkHtml = buildPosterSheetHtml({ night: true, desktopPng: png, mobilePng: png, iconDir });

  assert.match(lightHtml, /<main class="day">/);
  assert.match(darkHtml, /<main class="night">/);
  [lightHtml, darkHtml].forEach((html) => {
    assert.match(html, /\.pc\{position:absolute;left:137px;top:82px;width:1396px;height:715px/);
    assert.match(html, /\.phone\{position:absolute;width:343px;height:715px;top:158px;right:72px/);
    assert.match(html, /\.logos\{position:absolute;bottom:58px;/);
    assert.match(html, /<div class="logos">/);
    assert.equal((html.match(/<i><\/i>/g) || []).length, 1, '底部图标应有一处分隔线');
    assert.doesNotMatch(html, /src="http|href="http/, '合成页不应引用外部资源');
    const bodyMarkup = html.slice(html.indexOf('<main class='));
    assert.doesNotMatch(
      bodyMarkup.replace(/<[^>]+>/g, ''),
      /[A-Za-z一-鿿]/,
      '画面外不应出现宣传文字'
    );
  });
});

test('海报尺寸读取：支持 PNG 与 JPEG 文件头', () => {
  const preview = readImageSize(path.join(repoRoot, 'assets', 'preview_dark.png'));
  assert.deepEqual(preview, { width: 2197, height: 1147 });
});
