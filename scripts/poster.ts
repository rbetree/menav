import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';

import { createLogger, startTimer } from '../src/lib/logging/logger.ts';
import { startServer } from './serve-dist.ts';
import { ensureSupportedNodeVersion } from './lib/node-version.ts';
import {
  POSTER_FIXED_TIME,
  POSTER_JPEG_QUALITY,
  POSTER_LOCALE,
  POSTER_TIMEZONE,
  POSTER_VIEWPORTS,
  applyPosterDemoConfig,
  applyPosterSiteIconMapping,
  buildPosterSheetHtml,
  readImageSize,
  resolvePosterIconDir,
  resolvePosterSiteIconFile,
  resolveSiteIconId,
} from './lib/poster.ts';

const log = createLogger('poster');

type PosterOptions = {
  outDir: string;
  write: boolean;
  keepTemp: boolean;
  serveDemo: boolean;
  sheetsFrom: string;
  help: boolean;
};

type DemoWorkspace = {
  rootDir: string;
  distDir: string;
};

type PosterPageChecks = {
  loadedWenkaiFaces: number;
  bodyFont: string;
  iconsLoaded: number;
  iconsFallback: number;
  clock: string;
  date: string;
  searchSubtitle: string;
  searchCards: number;
  activeElement: string;
};

type PosterCapture = {
  desktop: Record<'light' | 'dark', string>;
  mobile: Record<'light' | 'dark', string>;
  checks: Record<string, PosterPageChecks>;
  externalRequests: string[];
  localErrors: string[];
};

type PosterSheetResult = {
  name: string;
  png: string;
  jpg: string;
};

const DEMO_COPY_ENTRIES = [
  'src',
  'scripts',
  'content',
  'assets',
  'bookmarks',
  'package.json',
  'tsconfig.json',
  'astro.config.mjs',
];
// 隔离副本只读取示例配置，不继承开发者本机的 MENAV_* 环境变量
const DEMO_CLEAN_ENV_KEYS = ['MENAV_CONFIG_DIR', 'MENAV_SNAPSHOT_FILE', 'MENAV_BACKEND_URL'];
const POSTER_IMAGE_FILES = [
  'menav-dark.jpg',
  'menav-light.jpg',
  'MeNav-dark.png',
  'MeNav-light.png',
];
const MAX_POSTER_JPG_BYTES = 600 * 1024;
const POSTER_SEARCH_TERM = '设计';
const POSTER_EXPECTED_CLOCK = '09:41';

function printUsage(): void {
  console.log(`用法：npm run poster -- [选项]

从当前工作树构建隔离示例站，复拍桌面首页与手机搜索结果，合成 README 明暗海报。
默认输出到 poster-out/，不会改动仓库；加 --write 才写入 docs/images/。

选项：
  --out <目录>       输出目录（默认 poster-out）
  --write            把 menav-dark.jpg 与 menav-light.jpg 写入 docs/images/
  --keep-temp        保留隔离构建副本便于排查
  --serve-demo       构建隔离示例站并启动本地服务，供外部浏览器采集
  --sheets-from <目录> 从已有截图生成明暗合成页 HTML，不启动浏览器
  --help             显示本说明`);
}

function parseArgs(argv: string[]): PosterOptions {
  const args = argv.slice();
  const outIndex = args.indexOf('--out');
  const outValue = outIndex >= 0 ? args[outIndex + 1] : '';
  const sheetsIndex = args.indexOf('--sheets-from');
  const sheetsValue = sheetsIndex >= 0 ? args[sheetsIndex + 1] : '';
  return {
    outDir: outValue ? String(outValue) : 'poster-out',
    write: args.includes('--write'),
    keepTemp: args.includes('--keep-temp'),
    serveDemo: args.includes('--serve-demo'),
    sheetsFrom: sheetsValue ? String(sheetsValue) : '',
    help: args.includes('--help') || args.includes('-h'),
  };
}

function createDemoWorkspace(repoRoot: string): DemoWorkspace {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-poster-'));
  DEMO_COPY_ENTRIES.forEach((entry) => {
    const source = path.join(repoRoot, entry);
    if (!fs.existsSync(source)) return;
    fs.cpSync(source, path.join(rootDir, entry), { recursive: true });
  });
  fs.mkdirSync(path.join(rootDir, 'config'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'config', '_default'), path.join(rootDir, 'config', '_default'), {
    recursive: true,
  });

  const commonPath = path.join(rootDir, 'config', '_default', 'pages', 'common.yml');
  const iconDir = resolvePosterIconDir(repoRoot);
  const demoYaml = applyPosterDemoConfig(fs.readFileSync(commonPath, 'utf8'));
  fs.writeFileSync(commonPath, applyPosterSiteIconMapping(demoYaml, iconDir), 'utf8');
  const pagesDir = path.join(rootDir, 'config', '_default', 'pages');
  fs.readdirSync(pagesDir).forEach((fileName) => {
    if (!fileName.endsWith('.yml')) return;
    const pagePath = path.join(pagesDir, fileName);
    if (pagePath === commonPath) return;
    fs.writeFileSync(
      pagePath,
      applyPosterSiteIconMapping(fs.readFileSync(pagePath, 'utf8'), iconDir),
      'utf8'
    );
  });

  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(rootDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  return { rootDir, distDir: path.join(rootDir, 'dist') };
}

function buildDemoWorkspace(demo: DemoWorkspace): void {
  const env: NodeJS.ProcessEnv = { ...process.env };
  DEMO_CLEAN_ENV_KEYS.forEach((key) => {
    delete env[key];
  });
  const registerScript = path.join(demo.rootDir, 'scripts', 'register-ts.cjs');
  const buildScript = path.join(demo.rootDir, 'scripts', 'build.ts');
  const result = spawnSync(process.execPath, ['-r', registerScript, buildScript], {
    cwd: demo.rootDir,
    stdio: 'inherit',
    env,
  });
  if (result.status !== 0) {
    throw new Error(`隔离示例构建失败（exit=${String(result.status)}）`);
  }
  if (!fs.existsSync(path.join(demo.distDir, 'index.html'))) {
    throw new Error('隔离示例构建未生成 dist/index.html');
  }
}

function removeDemoWorkspace(demo: DemoWorkspace): void {
  const link = path.join(demo.rootDir, 'node_modules');
  try {
    fs.unlinkSync(link);
  } catch {
    try {
      fs.rmdirSync(link);
    } catch {
      // 链接已不存在时直接清理目录
    }
  }
  fs.rmSync(demo.rootDir, { recursive: true, force: true });
}

async function installLocalRoutes(
  context: BrowserContext,
  baseUrl: string,
  iconDir: string,
  externalRequests: Set<string>
): Promise<void> {
  await context.route('**/*', async (route) => {
    const requestUrl = route.request().url();
    if (requestUrl.startsWith(baseUrl)) {
      await route.continue();
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(requestUrl);
    } catch {
      externalRequests.add(requestUrl);
      await route.abort();
      return;
    }
    // 示例站默认用 favicon 服务取站点图标；复拍时由仓库内 SVG 本地响应，不访问外网
    if (parsed.hostname === 't3.gstatic.cn' || parsed.hostname === 't3.gstatic.com') {
      const iconId = resolveSiteIconId(parsed.searchParams.get('url') || '');
      if (iconId) {
        const fileName = resolvePosterSiteIconFile(iconId, iconDir);
        const icon = fs.readFileSync(path.join(iconDir, fileName));
        await route.fulfill({
          status: 200,
          contentType: fileName.endsWith('.png') ? 'image/png' : 'image/svg+xml; charset=utf-8',
          body: icon,
        });
        return;
      }
      await route.abort();
      return;
    }
    externalRequests.add(requestUrl);
    await route.abort();
  });
}

function watchPage(page: Page, baseUrl: string, localErrors: string[]): void {
  page.on('pageerror', (error) => {
    localErrors.push(`pageerror: ${error.message}`);
  });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // 被拦截的 favicon 请求会留下资源加载失败日志，页面会按设计回退到 Font Awesome
    if (/Failed to load resource/i.test(text)) return;
    localErrors.push(`console: ${text}`);
  });
  page.on('response', (response) => {
    if (response.url().startsWith(baseUrl) && response.status() >= 400) {
      localErrors.push(`http ${response.status()} ${response.url()}`);
    }
  });
}

async function waitForMenavReady(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean(document.getElementById('menav-runtime-config')), null, {
    timeout: 8000,
  });
  await page.waitForFunction(() => document.body.classList.contains('loaded'), null, {
    timeout: 8000,
  });
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

async function waitForVisibleIconsReady(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const imgs = Array.from(
        document.querySelectorAll<HTMLImageElement>('.page.active img.favicon-icon')
      ).filter((img) => {
        const rect = img.getBoundingClientRect();
        return (
          rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight
        );
      });
      return (
        imgs.length > 0 &&
        imgs.every(
          (img) => img.complete && (img.naturalWidth > 0 || img.classList.contains('error'))
        )
      );
    },
    null,
    { timeout: 8000 }
  );
}

function collectPageChecks(page: Page): Promise<PosterPageChecks> {
  return page.evaluate(() => {
    const loadedWenkaiFaces = Array.from(document.fonts).filter(
      (face) => face.status === 'loaded' && /LXGW WenKai/i.test(face.family)
    ).length;
    const activePage = document.querySelector('.page.active');
    const inViewport = (rect: DOMRect) =>
      rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
    const imgs = Array.from(
      activePage?.querySelectorAll<HTMLImageElement>('img.favicon-icon') || []
    ).filter((img) => inViewport(img.getBoundingClientRect()));
    // 加载失败的 favicon 会被隐藏并显示 Font Awesome 回退图标，按 loaded 与 visible fallback 分别统计
    const fallbackIcons = Array.from(
      activePage?.querySelectorAll<HTMLElement>('.icon-fallback.visible') || []
    ).filter((el) => inViewport(el.getBoundingClientRect()));
    return {
      loadedWenkaiFaces,
      bodyFont: getComputedStyle(document.body).fontFamily,
      iconsLoaded: imgs.filter((img) => img.classList.contains('loaded') && img.naturalWidth > 0)
        .length,
      iconsFallback: fallbackIcons.length,
      clock: document.getElementById('dashboard-clock')?.textContent || '',
      date: document.getElementById('dashboard-date')?.textContent || '',
      searchSubtitle: document.querySelector('#search-results .subtitle')?.textContent || '',
      searchCards: document.querySelectorAll('#search-results .site-card').length,
      activeElement: document.activeElement?.id || document.activeElement?.tagName || '',
    };
  });
}

async function captureDesktop(options: {
  browser: Browser;
  baseUrl: string;
  iconDir: string;
  theme: 'light' | 'dark';
  outPath: string;
  externalRequests: Set<string>;
  localErrors: string[];
}): Promise<PosterPageChecks> {
  const { browser, baseUrl, iconDir, theme, outPath, externalRequests, localErrors } = options;
  const context = await browser.newContext({
    viewport: { width: POSTER_VIEWPORTS.desktop.width, height: POSTER_VIEWPORTS.desktop.height },
    deviceScaleFactor: POSTER_VIEWPORTS.desktop.deviceScaleFactor,
    locale: POSTER_LOCALE,
    timezoneId: POSTER_TIMEZONE,
    reducedMotion: 'reduce',
  });
  try {
    await installLocalRoutes(context, baseUrl, iconDir, externalRequests);
    await context.addInitScript(
      (payload: { theme: string }) => {
        localStorage.setItem('theme', payload.theme);
      },
      { theme }
    );
    const page = await context.newPage();
    watchPage(page, baseUrl, localErrors);
    await page.clock.setFixedTime(new Date(POSTER_FIXED_TIME));
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await waitForMenavReady(page);
    await page.waitForFunction(
      (expected) => document.getElementById('dashboard-clock')?.textContent === expected,
      POSTER_EXPECTED_CLOCK,
      { timeout: 8000 }
    );
    await waitForVisibleIconsReady(page);
    await page.waitForTimeout(200);
    const checks = await collectPageChecks(page);
    await page.screenshot({ path: outPath, type: 'png' });
    return checks;
  } finally {
    await context.close();
  }
}

async function captureMobile(options: {
  browser: Browser;
  baseUrl: string;
  iconDir: string;
  theme: 'light' | 'dark';
  outPath: string;
  externalRequests: Set<string>;
  localErrors: string[];
}): Promise<PosterPageChecks> {
  const { browser, baseUrl, iconDir, theme, outPath, externalRequests, localErrors } = options;
  const context = await browser.newContext({
    viewport: { width: POSTER_VIEWPORTS.mobile.width, height: POSTER_VIEWPORTS.mobile.height },
    deviceScaleFactor: POSTER_VIEWPORTS.mobile.deviceScaleFactor,
    locale: POSTER_LOCALE,
    timezoneId: POSTER_TIMEZONE,
    reducedMotion: 'reduce',
    hasTouch: true,
    isMobile: true,
  });
  try {
    await installLocalRoutes(context, baseUrl, iconDir, externalRequests);
    await context.addInitScript(
      (payload: { theme: string }) => {
        localStorage.setItem('theme', payload.theme);
      },
      { theme }
    );
    const page = await context.newPage();
    watchPage(page, baseUrl, localErrors);
    await page.clock.setFixedTime(new Date(POSTER_FIXED_TIME));
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await waitForMenavReady(page);
    await page.focus('#search');
    await page.fill('#search', POSTER_SEARCH_TERM);
    await page.waitForFunction(
      () => {
        const results = document.getElementById('search-results');
        const subtitle = results?.querySelector('.subtitle')?.textContent || '';
        return (
          Boolean(results?.classList.contains('active')) &&
          subtitle.includes('找到') &&
          (results?.querySelectorAll('.site-card').length || 0) > 0
        );
      },
      null,
      { timeout: 10000 }
    );
    await waitForVisibleIconsReady(page);
    await page.evaluate(() => {
      document.getElementById('search')?.blur();
    });
    await page.waitForFunction(() => document.activeElement?.id !== 'search', null, {
      timeout: 3000,
    });
    await page.waitForTimeout(200);
    const checks = await collectPageChecks(page);
    await page.screenshot({ path: outPath, type: 'png' });
    return checks;
  } finally {
    await context.close();
  }
}

async function capturePosterScreens(options: {
  browser: Browser;
  baseUrl: string;
  iconDir: string;
  screensDir: string;
}): Promise<PosterCapture> {
  const { browser, baseUrl, iconDir, screensDir } = options;
  fs.mkdirSync(screensDir, { recursive: true });
  const externalRequests = new Set<string>();
  const localErrors: string[] = [];
  const desktop: Record<'light' | 'dark', string> = { light: '', dark: '' };
  const mobile: Record<'light' | 'dark', string> = { light: '', dark: '' };
  const checks: Record<string, PosterPageChecks> = {};

  for (const theme of ['light', 'dark'] as const) {
    desktop[theme] = path.join(screensDir, `desktop-${theme}.png`);
    checks[`desktop-${theme}`] = await captureDesktop({
      browser,
      baseUrl,
      iconDir,
      theme,
      outPath: desktop[theme],
      externalRequests,
      localErrors,
    });
  }
  for (const theme of ['dark', 'light'] as const) {
    mobile[theme] = path.join(screensDir, `mobile-${theme}.png`);
    checks[`mobile-${theme}`] = await captureMobile({
      browser,
      baseUrl,
      iconDir,
      theme,
      outPath: mobile[theme],
      externalRequests,
      localErrors,
    });
  }

  return {
    desktop,
    mobile,
    checks,
    externalRequests: Array.from(externalRequests).sort(),
    localErrors,
  };
}

function assertCapture(capture: PosterCapture): void {
  if (capture.localErrors.length > 0) {
    throw new Error(`复拍页面出现错误：${capture.localErrors.join('; ')}`);
  }
  if (capture.externalRequests.length > 0) {
    throw new Error(`复拍页面请求了外部地址：${capture.externalRequests.join('; ')}`);
  }
  for (const [label, checks] of Object.entries(capture.checks)) {
    if (checks.loadedWenkaiFaces === 0 || !checks.bodyFont.includes('LXGW WenKai')) {
      throw new Error(`${label} 未实际加载内置文楷字体`);
    }
    if (checks.iconsLoaded + checks.iconsFallback === 0) {
      throw new Error(`${label} 没有可检查的站点图标`);
    }
    if (label.startsWith('desktop')) {
      if (checks.clock !== POSTER_EXPECTED_CLOCK) {
        throw new Error(`${label} 固定时间未生效：${checks.clock}`);
      }
    } else {
      if (!checks.searchSubtitle.includes('找到') || checks.searchCards === 0) {
        throw new Error(`${label} 搜索「${POSTER_SEARCH_TERM}」没有结果`);
      }
      if (checks.activeElement === 'search') {
        throw new Error(`${label} 截图前搜索框仍有焦点`);
      }
    }
  }
}

function pngDataUrl(filePath: string): string {
  return `data:image/png;base64,${fs.readFileSync(filePath).toString('base64')}`;
}

async function composePosters(options: {
  browser: Browser;
  capture: PosterCapture;
  iconDir: string;
  outDir: string;
}): Promise<PosterSheetResult[]> {
  const { browser, capture, iconDir, outDir } = options;
  const sheets = [
    {
      night: true,
      name: 'menav-dark',
      pngName: 'MeNav-dark.png',
      desktopPng: capture.desktop.dark,
      mobilePng: capture.mobile.light,
    },
    {
      night: false,
      name: 'menav-light',
      pngName: 'MeNav-light.png',
      desktopPng: capture.desktop.light,
      mobilePng: capture.mobile.dark,
    },
  ];
  const results: PosterSheetResult[] = [];
  for (const sheet of sheets) {
    const html = buildPosterSheetHtml({
      night: sheet.night,
      desktopPng: pngDataUrl(sheet.desktopPng),
      mobilePng: pngDataUrl(sheet.mobilePng),
      iconDir,
    });
    const context = await browser.newContext({
      viewport: { width: POSTER_VIEWPORTS.sheet.width, height: POSTER_VIEWPORTS.sheet.height },
      deviceScaleFactor: POSTER_VIEWPORTS.sheet.deviceScaleFactor,
    });
    try {
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      await page.evaluate(async () => {
        await Promise.all(
          Array.from(document.images).map((img) => img.decode().catch(() => undefined))
        );
      });
      const pngPath = path.join(outDir, sheet.pngName);
      const jpgPath = path.join(outDir, `${sheet.name}.jpg`);
      await page.screenshot({ path: pngPath, type: 'png' });
      await page.screenshot({ path: jpgPath, type: 'jpeg', quality: POSTER_JPEG_QUALITY });
      results.push({ name: sheet.name, png: pngPath, jpg: jpgPath });
    } finally {
      await context.close();
    }
  }
  return results;
}

function readInstalledVersion(repoRoot: string, packageName: string): string {
  try {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'node_modules', packageName, 'package.json'), 'utf8')
    ) as { version?: string };
    return packageJson.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

function getGitSource(repoRoot: string): { commit: string; dirty: boolean } {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    return { commit, dirty: status.length > 0 };
  } catch {
    return { commit: 'unknown', dirty: true };
  }
}

function collectImageInfo(
  outDir: string
): Record<string, { width: number; height: number; bytes: number }> {
  const info: Record<string, { width: number; height: number; bytes: number }> = {};
  POSTER_IMAGE_FILES.forEach((name) => {
    const filePath = path.join(outDir, name);
    if (!fs.existsSync(filePath)) return;
    const size = readImageSize(filePath);
    info[name] = {
      width: size.width,
      height: size.height,
      bytes: fs.statSync(filePath).size,
    };
  });
  return info;
}

// 外部浏览器采集时冻结首页时钟；仅写入隔离副本，不改仓库源码
function injectFixedTimeScript(distDir: string): void {
  const indexPath = path.join(distDir, 'index.html');
  const html = fs.readFileSync(indexPath, 'utf8');
  const script = `<script>(function(){var fixed=new Date('${POSTER_FIXED_TIME}').getTime();var RealDate=Date;function FixedDate(){var args=Array.prototype.slice.call(arguments);if(args.length===0)return new RealDate(fixed);return new (Function.prototype.bind.apply(RealDate,[null].concat(args)))();}FixedDate.prototype=RealDate.prototype;FixedDate.now=function(){return fixed;};FixedDate.parse=RealDate.parse;FixedDate.UTC=RealDate.UTC;window.Date=FixedDate;})();</script>`;
  if (!html.includes('</head>')) throw new Error('隔离示例 dist/index.html 缺少 </head>');
  fs.writeFileSync(indexPath, html.replace('</head>', `${script}</head>`), 'utf8');
}

function writePosterSheets(screensDir: string, iconDir: string, outDir: string): string[] {
  const screens = path.resolve(screensDir);
  ['desktop-light.png', 'desktop-dark.png', 'mobile-light.png', 'mobile-dark.png'].forEach(
    (file) => {
      const filePath = path.join(screens, file);
      if (!fs.existsSync(filePath)) throw new Error(`缺少海报截图：${filePath}`);
    }
  );
  const sheetsDir = path.join(outDir, 'sheets');
  fs.mkdirSync(sheetsDir, { recursive: true });
  const sheets = [
    {
      night: true,
      name: 'menav-dark',
      desktopPng: path.join(screens, 'desktop-dark.png'),
      mobilePng: path.join(screens, 'mobile-light.png'),
    },
    {
      night: false,
      name: 'menav-light',
      desktopPng: path.join(screens, 'desktop-light.png'),
      mobilePng: path.join(screens, 'mobile-dark.png'),
    },
  ];
  return sheets.map((sheet) => {
    const html = buildPosterSheetHtml({
      night: sheet.night,
      desktopPng: pngDataUrl(sheet.desktopPng),
      mobilePng: pngDataUrl(sheet.mobilePng),
      iconDir,
    });
    const htmlPath = path.join(sheetsDir, `${sheet.name}.html`);
    fs.writeFileSync(htmlPath, html, 'utf8');
    return htmlPath;
  });
}

async function main() {
  const elapsedMs = startTimer();
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }

  const repoRoot = path.resolve(__dirname, '..');
  if (!ensureSupportedNodeVersion({ repoRoot, log, command: 'npm run poster' })) {
    process.exitCode = 1;
    return;
  }

  const outDir = path.isAbsolute(options.outDir)
    ? options.outDir
    : path.join(repoRoot, options.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const iconDir = resolvePosterIconDir(repoRoot);

  if (options.sheetsFrom) {
    const htmlFiles = writePosterSheets(options.sheetsFrom, iconDir, outDir);
    htmlFiles.forEach((file) => log.info('合成页', { file }));
    log.ok('完成', { ms: elapsedMs(), out: path.relative(repoRoot, outDir) || outDir });
    return;
  }

  log.info('准备隔离示例构建');
  const demo = createDemoWorkspace(repoRoot);
  let server: import('node:http').Server | null = null;
  let browser: Browser | null = null;
  try {
    buildDemoWorkspace(demo);
    if (options.serveDemo) injectFixedTimeScript(demo.distDir);
    const started = await startServer({
      rootDir: demo.distDir,
      host: '127.0.0.1',
      port: 0,
      strictPort: true,
    });
    server = started.server;
    const baseUrl = `http://127.0.0.1:${started.port}`;
    if (options.serveDemo) {
      log.info('演示站已启动', { url: baseUrl, demoDir: demo.rootDir });
      console.log(`POSTER_DEMO_URL=${baseUrl}`);
      console.log(`POSTER_DEMO_DIR=${demo.rootDir}`);
      await new Promise<void>((resolve) => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
      });
      return;
    }

    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
        : {}),
    });
    const capture = await capturePosterScreens({
      browser,
      baseUrl,
      iconDir,
      screensDir: path.join(outDir, 'screens'),
    });
    assertCapture(capture);
    const sheets = await composePosters({ browser, capture, iconDir, outDir });

    const images = collectImageInfo(outDir);
    Object.entries(images).forEach(([name, info]) => {
      log.info('图片', {
        file: name,
        size: `${info.width}x${info.height}`,
        bytes: info.bytes,
        kib: Math.round(info.bytes / 1024),
      });
    });
    Object.entries(images).forEach(([name, info]) => {
      if (name.endsWith('.jpg') && info.bytes > MAX_POSTER_JPG_BYTES) {
        log.warn('JPG 超过 600 KiB 建议', { file: name, kib: Math.round(info.bytes / 1024) });
      }
    });

    const metadata = {
      generatedAt: new Date().toISOString(),
      source: getGitSource(repoRoot),
      runtime: {
        node: process.versions.node,
        chromium: browser.version(),
      },
      fonts: {
        wenkai: readInstalledVersion(repoRoot, 'lxgw-wenkai-webfont'),
      },
      icons: {
        logos: '@iconify-json/logos@1.2.21',
        directory: 'assets/poster/logos',
      },
      capture: {
        locale: POSTER_LOCALE,
        timezone: POSTER_TIMEZONE,
        fixedTime: POSTER_FIXED_TIME,
        searchTerm: POSTER_SEARCH_TERM,
        desktop: `${POSTER_VIEWPORTS.desktop.width}x${POSTER_VIEWPORTS.desktop.height}@${POSTER_VIEWPORTS.desktop.deviceScaleFactor}x`,
        mobile: `${POSTER_VIEWPORTS.mobile.width}x${POSTER_VIEWPORTS.mobile.height}@${POSTER_VIEWPORTS.mobile.deviceScaleFactor}x`,
        sheet: `${POSTER_VIEWPORTS.sheet.width}x${POSTER_VIEWPORTS.sheet.height}@${POSTER_VIEWPORTS.sheet.deviceScaleFactor}x`,
        jpegQuality: POSTER_JPEG_QUALITY,
      },
      images,
      checks: capture.checks,
      externalRequests: capture.externalRequests,
      sheets: sheets.map((sheet) => sheet.name),
    };
    fs.writeFileSync(
      path.join(outDir, 'poster-meta.json'),
      `${JSON.stringify(metadata, null, 2)}\n`,
      'utf8'
    );

    if (options.write) {
      const imagesDir = path.join(repoRoot, 'docs', 'images');
      fs.mkdirSync(imagesDir, { recursive: true });
      ['menav-dark.jpg', 'menav-light.jpg'].forEach((name) => {
        fs.copyFileSync(path.join(outDir, name), path.join(imagesDir, name));
      });
      log.ok('已写入 docs/images', { files: 2 });
    } else {
      log.info('未改动仓库：核对 poster-out/ 对照图后运行 npm run poster -- --write');
    }
    log.ok('完成', { ms: elapsedMs(), out: path.relative(repoRoot, outDir) || outDir });
  } finally {
    if (browser) await browser.close();
    if (server) {
      await new Promise<void>((resolve) => {
        server?.close(() => resolve());
      });
    }
    if (options.keepTemp) {
      log.info('保留隔离构建副本', { dir: demo.rootDir });
    } else {
      removeDemoWorkspace(demo);
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    log.error('失败', { message: error instanceof Error ? error.message : String(error) });
    if (process.env.MENAV_VERBOSE && error instanceof Error && error.stack) {
      console.error(error.stack);
    }
    process.exitCode = 1;
  });
}

export { parseArgs };
