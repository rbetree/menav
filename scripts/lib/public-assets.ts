import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_OG_IMAGE_PATH } from '../../src/lib/html/og.ts';
import { collectSitesRecursively } from '../../src/lib/site-data/sites.ts';
import {
  isSnapshotAssetPath,
  isSnapshotAssetData,
  resolveSnapshotAssetReference,
} from '../../src/shared/snapshot-assets.ts';

type PublicAssetsLogger = {
  warn: (message: string, meta?: Record<string, unknown>) => void;
};

type SiteLike = {
  favicon?: string;
  logo?: string;
  og?: { image?: string };
};

type SiteItemLike = {
  faviconUrl?: unknown;
};

type PageConfigLike = {
  sites?: SiteItemLike[];
  categories?: unknown[];
};

type NavigationItemLike = {
  id?: unknown;
};

type ConfigLike = {
  site?: SiteLike;
  navigation?: NavigationItemLike[];
  pages?: Record<string, PageConfigLike | unknown>;
  snapshot?: { assets: Record<string, string> };
  [key: string]: unknown;
};

type EsbuildLike = {
  buildSync: (options: Record<string, unknown>) => void;
  transformSync: (
    source: string,
    options: Record<string, unknown>
  ) => {
    code: string;
  };
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getErrorStack(error: unknown): string | undefined {
  return error instanceof Error ? error.stack : undefined;
}

function isPageConfig(value: unknown): value is PageConfigLike {
  return Boolean(value && typeof value === 'object');
}

function loadEsbuild(): EsbuildLike | null {
  try {
    return require('esbuild') as EsbuildLike;
  } catch {
    return null;
  }
}

function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function copyFile(srcPath: string, destPath: string): void {
  ensureDir(path.dirname(destPath));
  fs.copyFileSync(srcPath, destPath);
}

function copyDirRecursive(src: string, dest: string): void {
  if (!fs.existsSync(src)) return;
  ensureDir(dest);

  fs.readdirSync(src, { withFileTypes: true }).forEach((entry) => {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
      return;
    }
    copyFile(srcPath, destPath);
  });
}

function tryBundleCss(
  srcPath: string,
  destPath: string,
  log: PublicAssetsLogger,
  verbose = false
): boolean {
  const esbuild = loadEsbuild();
  if (!esbuild) {
    return false;
  }

  try {
    esbuild.buildSync({
      entryPoints: [path.resolve(srcPath)],
      outfile: path.resolve(destPath),
      bundle: true,
      minify: true,
      logLevel: 'silent',
    });
    return true;
  } catch (error) {
    log.warn('CSS bundle 失败，降级为复制', {
      message: getErrorMessage(error),
    });
    const stack = getErrorStack(error);
    if (verbose && stack) console.error(stack);
    return false;
  }
}

function prepareCssAssets(log: PublicAssetsLogger, verbose = false): void {
  if (!tryBundleCss('assets/style.css', 'public/assets/style.css', log, verbose)) {
    copyFile('assets/style.css', 'public/assets/style.css');
    copyDirRecursive('assets/styles', 'public/assets/styles');
  }
}

function writeMinifiedStaticScript(
  source: string,
  destPath: string,
  log: PublicAssetsLogger,
  verbose = false
): boolean {
  const esbuild = loadEsbuild();
  if (!esbuild) {
    return false;
  }

  try {
    const result = esbuild.transformSync(source, {
      loader: 'js',
      minify: true,
      charset: 'utf8',
    });
    ensureDir(path.dirname(destPath));
    fs.writeFileSync(destPath, result.code);
    return true;
  } catch (error) {
    log.warn('压缩静态脚本失败，已降级为原始脚本', {
      path: destPath,
      message: getErrorMessage(error),
    });
    const stack = getErrorStack(error);
    if (verbose && stack) console.error(stack);
    return false;
  }
}

function prepareFontAwesomeAssets(log: PublicAssetsLogger): void {
  const packageRoot = path.join('node_modules', '@fortawesome', 'fontawesome-free');
  const cssSource = path.join(packageRoot, 'css', 'all.min.css');
  const webfontsSource = path.join(packageRoot, 'webfonts');
  if (!fs.existsSync(cssSource) || !fs.existsSync(webfontsSource)) {
    throw new Error(
      '未找到 @fortawesome/fontawesome-free，请先运行 npm ci 安装依赖（Font Awesome 自托管资源缺失）'
    );
  }
  // all.min.css 以 ../webfonts/ 引用字体，保持 css/ 与 webfonts/ 的相对结构。
  copyFile(cssSource, 'public/assets/fontawesome/css/all.min.css');
  copyDirRecursive(webfontsSource, 'public/assets/fontawesome/webfonts');
  void log;
}

const WENKAI_FONT_CSS_URL = 'assets/fonts/wenkai/style.css';
const WENKAI_FONT_PACKAGE = 'lxgw-wenkai-webfont';
const WENKAI_FONT_VARIANT_CSS = ['lxgwwenkai-regular.css', 'lxgwwenkai-bold.css'];
const WENKAI_FONT_LICENSE_FILES = ['OFL.txt', 'LICENSE'];

type WenkaiFontAssetOptions = {
  cwd?: string;
  publicDir?: string;
  packageRoot?: string;
};

function isBuiltinWenkaiCssUrl(raw: unknown): boolean {
  const value = String(raw || '').trim();
  if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return false;
  const normalized = path.posix.normalize(value.replace(/\\/g, '/').replace(/^\.\//, ''));
  return normalized === WENKAI_FONT_CSS_URL;
}

function collectCssUrls(css: string): string[] {
  const urls: string[] = [];
  const pattern = /url\(\s*['"]?([^'")]+)['"]?\s*\)/g;
  let match = pattern.exec(css);
  while (match) {
    urls.push(match[1].trim());
    match = pattern.exec(css);
  }
  return urls;
}

function prepareWenkaiFontAssets(
  config: ConfigLike,
  log: PublicAssetsLogger,
  options: WenkaiFontAssetOptions = {}
): void {
  const fonts =
    config.fonts && typeof config.fonts === 'object'
      ? (config.fonts as Record<string, unknown>)
      : {};
  const source = String(fonts.source || '')
    .trim()
    .toLowerCase();
  if (source !== 'css') return;
  if (!isBuiltinWenkaiCssUrl(fonts.cssUrl || fonts.href)) return;

  const cwd = path.resolve(options.cwd || process.cwd());
  const packageRoot = path.resolve(
    options.packageRoot || path.join(cwd, 'node_modules', WENKAI_FONT_PACKAGE)
  );
  if (!fs.existsSync(packageRoot)) {
    throw new Error(
      `未找到 ${WENKAI_FONT_PACKAGE}@1.7.0，请先运行 npm ci 安装依赖（内置霞鹜文楷字体资源缺失）`
    );
  }

  const referencedFiles = new Set<string>();
  const cssParts: string[] = [];

  for (const cssFile of WENKAI_FONT_VARIANT_CSS) {
    const cssPath = path.join(packageRoot, cssFile);
    if (!fs.existsSync(cssPath)) {
      throw new Error(
        `霞鹜文楷字体 CSS 缺失：${cssFile}（请确认已安装 ${WENKAI_FONT_PACKAGE}@1.7.0）`
      );
    }
    const css = fs.readFileSync(cssPath, 'utf8');
    if (!css.includes('font-display: swap') || !css.includes('unicode-range:')) {
      throw new Error(`霞鹜文楷字体 CSS 缺少 font-display 或 unicode-range：${cssFile}`);
    }
    const urls = collectCssUrls(css);
    if (urls.length === 0) {
      throw new Error(`霞鹜文楷字体 CSS 未引用任何字体文件：${cssFile}`);
    }
    for (const url of urls) {
      // 只接受包内 ./files/ 相对地址，避免生成产物引用到包外或缺失文件。
      const relative = url.startsWith('./files/') ? path.posix.normalize(url.slice(2)) : '';
      if (!relative.startsWith('files/') || relative.includes('..')) {
        throw new Error(`霞鹜文楷字体 CSS 包含不受支持的地址：${url}（${cssFile}）`);
      }
      if (!fs.existsSync(path.join(packageRoot, relative))) {
        throw new Error(`霞鹜文楷字体资源缺失：${relative}（${cssFile} 引用）`);
      }
      referencedFiles.add(relative);
    }
    cssParts.push(css.trim());
  }

  for (const licenseFile of WENKAI_FONT_LICENSE_FILES) {
    if (!fs.existsSync(path.join(packageRoot, licenseFile))) {
      throw new Error(`霞鹜文楷字体许可文件缺失：${licenseFile}`);
    }
  }

  const publicDir = path.resolve(options.publicDir || path.join(cwd, 'public'));
  const destinationCss = path.join(publicDir, WENKAI_FONT_CSS_URL);
  const destinationDir = path.dirname(destinationCss);
  referencedFiles.forEach((relative) => {
    copyFile(path.join(packageRoot, relative), path.join(destinationDir, relative));
  });
  // 合并 400/700 两份 CSS，避免浏览器串行解析 @import；字重与 unicode-range 原样保留。
  const header = `/* ${WENKAI_FONT_PACKAGE}@1.7.0：LXGW WenKai 400/700，OFL-1.1，见同目录 OFL.txt 与 LICENSE */`;
  fs.writeFileSync(destinationCss, [header, ...cssParts].join('\n') + '\n', 'utf8');
  WENKAI_FONT_LICENSE_FILES.forEach((licenseFile) => {
    copyFile(path.join(packageRoot, licenseFile), path.join(destinationDir, licenseFile));
  });
  void log;
}

function preparePinyinMatchScript(log: PublicAssetsLogger, verbose = false): void {
  const { pinyinMatchScript } = require('../../assets/pinyin-match.ts') as {
    pinyinMatchScript: string;
  };

  if (!writeMinifiedStaticScript(pinyinMatchScript, 'public/pinyin-match.js', log, verbose)) {
    ensureDir(path.dirname('public/pinyin-match.js'));
    fs.writeFileSync('public/pinyin-match.js', pinyinMatchScript);
  }
}

function copyLocalFaviconUrls(config: ConfigLike, log: PublicAssetsLogger): void {
  const copied = new Set();

  const copyLocalAsset = (rawUrl: unknown): void => {
    const raw = String(rawUrl || '').trim();
    if (!raw || /^https?:\/\//i.test(raw)) return;

    const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\//, '');
    if (!rel.startsWith('assets/')) return;

    const normalized = path.posix.normalize(rel);
    if (!normalized.startsWith('assets/') || copied.has(normalized)) return;
    copied.add(normalized);

    const srcPath = path.join(process.cwd(), normalized);
    const destPath = path.join(process.cwd(), 'public', normalized);
    if (!fs.existsSync(srcPath)) {
      log.warn('faviconUrl 本地文件不存在', { path: normalized });
      return;
    }

    copyFile(srcPath, destPath);
  };

  if (!config || !Array.isArray(config.navigation)) return;

  config.navigation.forEach((navItem) => {
    const pageId = navItem && navItem.id ? String(navItem.id) : '';
    if (!pageId) return;
    const pageConfig = config.pages && config.pages[pageId] ? config.pages[pageId] : config[pageId];
    if (!isPageConfig(pageConfig)) return;

    if (Array.isArray(pageConfig.sites)) {
      pageConfig.sites.forEach((site) => site && copyLocalAsset(site.faviconUrl));
    }

    if (Array.isArray(pageConfig.categories)) {
      const sites: SiteItemLike[] = [];
      pageConfig.categories.forEach((category) => collectSitesRecursively(category, sites));
      sites.forEach((site) => site && copyLocalAsset(site.faviconUrl));
    }
  });
}

function copySiteImage(raw: unknown, label: string, log: PublicAssetsLogger): void {
  const value = String(raw || '').trim();
  if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return;

  const reference = resolveSnapshotAssetReference(value);
  if (!reference) {
    log.warn(`${label} 路径不受支持，需位于 assets/ 或为根目录文件名`, { path: value });
    return;
  }
  if (!fs.existsSync(reference.source)) {
    log.warn(`${label} 本地文件不存在`, { path: reference.source });
    return;
  }

  // 保留配置中的相对路径，页面里的 ./<path> 才能与复制结果对上。
  copyFile(reference.source, path.join('public', reference.destination));
}

function copySiteImages(config: ConfigLike, log: PublicAssetsLogger): void {
  const site = config && config.site ? config.site : {};
  copySiteImage(site.favicon, 'favicon', log);
  copySiteImage(site.logo, 'logo', log);
  // OG 默认图与 DefaultLayout 的默认值保持一致，旧配置缺 og 键时也要复制；
  // 默认图不存在时不复制，布局层同样会省略图片标签避免死链。
  if (site.og?.image) {
    copySiteImage(site.og.image, 'og.image', log);
  } else if (fs.existsSync(DEFAULT_OG_IMAGE_PATH)) {
    copySiteImage(DEFAULT_OG_IMAGE_PATH, 'og.image', log);
  }
}

function prepareIconAssets(config: ConfigLike, log: PublicAssetsLogger): void {
  if (config.snapshot) {
    for (const [relative, data] of Object.entries(config.snapshot.assets)) {
      if (!isSnapshotAssetPath(relative)) {
        throw new Error('快照图片路径无效：' + relative);
      }
      if (!isSnapshotAssetData(data)) throw new Error('快照图片数据无效');
    }
    // 先落清单，写入中断后下次构建也能清理已生成的图片。
    fs.writeFileSync(
      path.resolve('public', '.menav-snapshot-assets.json'),
      JSON.stringify(Object.keys(config.snapshot.assets))
    );
    for (const [relative, data] of Object.entries(config.snapshot.assets)) {
      const destination = path.resolve('public', relative);
      ensureDir(path.dirname(destination));
      fs.writeFileSync(destination, Buffer.from(data, 'base64'));
    }
    return;
  }
  copyLocalFaviconUrls(config, log);
  copySiteImages(config, log);
}

export {
  ensureDir,
  getErrorMessage,
  getErrorStack,
  prepareCssAssets,
  prepareFontAwesomeAssets,
  prepareIconAssets,
  preparePinyinMatchScript,
  prepareWenkaiFontAssets,
};
export type { ConfigLike, PublicAssetsLogger, WenkaiFontAssetOptions };
