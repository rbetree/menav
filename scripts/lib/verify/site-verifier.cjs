'use strict';

const { createHash } = require('node:crypto');

const { exitCodeForStatus } = require('../setup/exit-codes.cjs');
const { createResult } = require('../setup/result.cjs');
const { runBrowserCheck } = require('./browser-verifier.cjs');

const CHECK_ORDER = [
  'homepage',
  'runtime_config',
  'expected_version',
  'page',
  'search_index',
  'index_version',
  'build_manifest',
  'search',
  'subpath_assets',
  'theme_fonts',
  'browser',
];
const RUNTIME_CONFIG_PATTERN =
  /<script[^>]*\bid=["']menav-runtime-config["'][^>]*>([\s\S]*?)<\/script>/i;
const ASSET_REF_PATTERN = /(?:href|src)\s*=\s*["']([^"']+)["']/gi;
const LINK_TAG_PATTERN = /<link\b[^>]*>/gi;
const ATTR_PATTERN = /\b([a-zA-Z-]+)\s*=\s*["']([^"']*)["']/g;
const CSS_URL_PATTERN = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
const BUILD_MANIFEST_FILE = 'menav-build.json';
const FONT_EXTENSION_PATTERN = /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i;
const MAX_ASSET_CHECKS = 40;
const MAX_FONT_CHECKS = 3;

// 与 src/lib/search-index 的内容字段和序列化顺序一致，用于核对索引地址的 ?v= 是否对应实际内容
const SEARCH_INDEX_CONTENT_FIELDS = [
  'pageId',
  'title',
  'description',
  'url',
  'icon',
  'type',
  'style',
  'faviconUrl',
  'forceIconMode',
  'categoryId',
  'categoryName',
  'categoryPath',
  'publishedAt',
  'source',
  'language',
  'languageColor',
  'stars',
  'forks',
  'issues',
  'external',
  'searchText',
];

function computeIndexContentVersion(index) {
  const content = {
    schemaVersion: index.schemaVersion,
    items: (Array.isArray(index.items) ? index.items : []).map((item) => {
      const ordered = {};
      SEARCH_INDEX_CONTENT_FIELDS.forEach((field) => {
        const value = item && typeof item === 'object' ? item[field] : undefined;
        if (value !== undefined) ordered[field] = value;
      });
      return ordered;
    }),
  };
  return createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 10);
}

function normalizeBaseUrl(raw) {
  const url = new URL(raw);
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractRuntimeConfig(html) {
  const match = html.match(RUNTIME_CONFIG_PATTERN);
  if (!match) return { ok: false, reason: 'HTML 缺少 menav-runtime-config 配置块' };
  let config;
  try {
    config = JSON.parse(match[1]);
  } catch {
    return { ok: false, reason: 'menav-runtime-config 不是有效 JSON' };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, reason: 'menav-runtime-config 不是 JSON 对象' };
  }
  return { ok: true, config };
}

function extractPageIds(config) {
  const registry =
    config && config.data && Array.isArray(config.data.pageRegistry)
      ? config.data.pageRegistry
      : [];
  return registry
    .map((entry) => (entry && typeof entry.id === 'string' ? entry.id : null))
    .filter(Boolean);
}

function extractHomePageId(config) {
  return config && config.data && typeof config.data.homePageId === 'string'
    ? config.data.homePageId
    : null;
}

function hasPageStructure(html, pageId) {
  const escaped = escapeRegExp(pageId);
  if (new RegExp(`data-page-template\\s*=\\s*["']${escaped}["']`).test(html)) return true;
  return new RegExp(`id\\s*=\\s*["']${escaped}["']`).test(html);
}

function extractAssetRefs(html) {
  const refs = new Set();
  let match;
  ASSET_REF_PATTERN.lastIndex = 0;
  while ((match = ASSET_REF_PATTERN.exec(html))) {
    const raw = String(match[1]).trim();
    if (!raw) continue;
    if (raw.startsWith('#')) continue;
    if (/^(?:https?:|data:|mailto:|tel:|javascript:|\/\/)/i.test(raw)) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
    refs.add(raw);
    if (refs.size >= MAX_ASSET_CHECKS) break;
  }
  return [...refs];
}

function extractStylesheetHrefs(html) {
  const hrefs = [];
  let tagMatch;
  LINK_TAG_PATTERN.lastIndex = 0;
  while ((tagMatch = LINK_TAG_PATTERN.exec(html))) {
    const attrs = {};
    let attrMatch;
    ATTR_PATTERN.lastIndex = 0;
    while ((attrMatch = ATTR_PATTERN.exec(tagMatch[0]))) {
      attrs[String(attrMatch[1]).toLowerCase()] = String(attrMatch[2]).trim();
    }
    if (!attrs.href) continue;
    if (!/\bstylesheet\b/i.test(attrs.rel || '')) continue;
    hrefs.push(attrs.href);
  }
  return hrefs;
}

function extractCssUrls(css) {
  const urls = new Set();
  let match;
  CSS_URL_PATTERN.lastIndex = 0;
  while ((match = CSS_URL_PATTERN.exec(css))) {
    const raw = String(match[2]).trim();
    if (!raw || raw.startsWith('data:')) continue;
    urls.add(raw);
  }
  return [...urls];
}

function commitMatches(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const left = actual.trim().toLowerCase();
  const right = expected.trim().toLowerCase();
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}

function isDynamicManifest(manifest) {
  const hasStaticFields =
    typeof manifest.buildId === 'string' || typeof manifest.version === 'string';
  return !hasStaticFields && ('publicationId' in manifest || 'revision' in manifest);
}

function itemMatchesQuery(item, needle) {
  if (!item || typeof item !== 'object') return false;
  return ['title', 'description', 'url', 'searchText'].some(
    (field) => typeof item[field] === 'string' && item[field].toLowerCase().includes(needle)
  );
}

async function fetchWithTimeout(fetchImpl, url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': 'menav-verify/1' },
    });
    const text = await response.text();
    return {
      ok: true,
      status: response.status,
      contentType: response.headers.get('content-type') || '',
      text,
    };
  } catch (error) {
    const name = error && error.name ? error.name : 'Error';
    const code = error && error.cause && error.cause.code ? String(error.cause.code) : '';
    const timeoutCodes = new Set([
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
      'ABORT_ERR',
    ]);
    if (name === 'AbortError' || name === 'TimeoutError' || timeoutCodes.has(code)) {
      return { ok: false, timeout: true, message: '请求超时' };
    }
    const message = error && error.message ? String(error.message) : String(error);
    return { ok: false, timeout: false, message: `${name}: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}

async function verifySite(config, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const baseUrl = normalizeBaseUrl(config.url);
  const checks = [];
  let homepageOk = false;
  let timedOut = false;
  let manifest = null;

  const add = (name, status, detail) => {
    const entry = { name, status };
    if (detail) entry.detail = detail;
    checks.push(entry);
    if (status === 'timeout') timedOut = true;
  };

  const skipRest = (afterName, reason) => {
    const index = CHECK_ORDER.indexOf(afterName);
    for (let i = index + 1; i < CHECK_ORDER.length; i += 1) {
      add(CHECK_ORDER[i], 'skipped', `未执行：${reason}`);
    }
  };

  const finalize = () => {
    const failed = checks.filter(
      (check) => check.status === 'failed' || check.status === 'timeout'
    );
    const browser = checks.find((check) => check.name === 'browser');
    let status;
    let verificationStatus;
    let nextAction = null;
    let retryable = false;

    if (timedOut) {
      status = 'timeout';
      verificationStatus = 'failed';
      nextAction = '检查网络或增大 --timeout 后重试';
      retryable = true;
    } else if (failed.length > 0) {
      status = 'verification_failed';
      verificationStatus = 'failed';
      nextAction =
        '根据失败检查项修复站点后重试；可先运行 npm run setup -- --target local --build 在本地复现';
    } else if (browser && browser.status === 'skipped') {
      status = 'partial';
      verificationStatus = 'partial';
      nextAction =
        '浏览器未验收；安装 Playwright 浏览器后重跑完整验证，或加 --require-browser 强制要求';
    } else {
      status = 'ok';
      verificationStatus = 'verified';
    }

    const fields = {
      target: 'site',
      mode: 'verify',
      status,
      steps: [],
      changes: [],
      url: baseUrl.href,
      built: null,
      deployed: homepageOk,
      verification: { status: verificationStatus, checks },
      nextAction,
      retryable,
    };
    if (failed.length > 0 || timedOut) {
      fields.error = {
        code: status,
        message:
          failed.map((check) => `${check.name}: ${check.detail || check.status}`).join('；') ||
          '验证超时',
        retryable,
      };
    }

    const result = createResult(fields);
    return { result, exitCode: exitCodeForStatus(status), manifest };
  };

  if (typeof fetchImpl !== 'function') {
    add('homepage', 'failed', '当前 Node.js 不提供 fetch，请使用 Node.js 22 或更高版本');
    skipRest('homepage', '无法发起请求');
    return finalize();
  }

  const home = await fetchWithTimeout(fetchImpl, baseUrl.href, config.timeoutMs);
  if (!home.ok) {
    add(
      'homepage',
      home.timeout ? 'timeout' : 'failed',
      home.timeout ? '首页请求超时' : `首页请求失败：${home.message}`
    );
    skipRest('homepage', '首页请求失败');
    return finalize();
  }
  if (home.status !== 200) {
    add('homepage', 'failed', `首页返回 HTTP ${home.status}`);
    skipRest('homepage', '首页请求失败');
    return finalize();
  }
  homepageOk = true;
  add('homepage', 'ok', `HTTP 200（${home.contentType || '无 content-type'}）`);

  const configResult = extractRuntimeConfig(home.text);
  if (!configResult.ok) {
    add('runtime_config', 'failed', configResult.reason);
    skipRest('runtime_config', '缺少运行时配置');
    return finalize();
  }
  const runtimeConfig = configResult.config;
  add(
    'runtime_config',
    'ok',
    `version=${String(runtimeConfig.version === undefined ? '未知' : runtimeConfig.version)}`
  );

  if (config.expectVersion) {
    if (String(runtimeConfig.version) === String(config.expectVersion)) {
      add('expected_version', 'ok', `版本 ${config.expectVersion}`);
    } else {
      add(
        'expected_version',
        'failed',
        `期望版本 ${config.expectVersion}，实际 ${String(runtimeConfig.version)}`
      );
    }
  } else {
    add('expected_version', 'skipped', '未提供预期版本');
  }

  const pageIds = extractPageIds(runtimeConfig);
  const pageUrl = new URL(baseUrl.href);
  pageUrl.searchParams.set('page', config.page);
  if (!pageIds.includes(config.page)) {
    add(
      'page',
      'failed',
      `页面 ${config.page} 不在 pageRegistry（单页回退返回 200 不代表页面存在）`
    );
  } else {
    const pageResponse = await fetchWithTimeout(fetchImpl, pageUrl.href, config.timeoutMs);
    if (!pageResponse.ok) {
      add(
        'page',
        pageResponse.timeout ? 'timeout' : 'failed',
        pageResponse.timeout
          ? `页面 ${config.page} 请求超时`
          : `页面 ${config.page} 请求失败：${pageResponse.message}`
      );
    } else if (pageResponse.status !== 200) {
      add('page', 'failed', `页面 ${config.page} 返回 HTTP ${pageResponse.status}`);
    } else {
      const pageConfigResult = extractRuntimeConfig(pageResponse.text);
      const responsePageIds = pageConfigResult.ok ? extractPageIds(pageConfigResult.config) : [];
      if (!pageConfigResult.ok) {
        add('page', 'failed', `页面 ${config.page} 的响应缺少运行时配置，可能是回退页面`);
      } else if (!responsePageIds.includes(config.page)) {
        add(
          'page',
          'failed',
          `页面 ${config.page} 的响应中 pageRegistry 不含该页面，可能是回退页面`
        );
      } else if (!hasPageStructure(pageResponse.text, config.page)) {
        add('page', 'failed', `页面 ${config.page} 的响应缺少页面结构，可能是回退页面`);
      } else {
        add('page', 'ok', `页面 ${config.page} 可直达（HTTP 200 且页面结构存在）`);
      }
    }
  }

  const searchIndexRef =
    typeof runtimeConfig.searchIndexUrl === 'string'
      ? runtimeConfig.searchIndexUrl
      : './search-index.json';
  let resolvedIndexUrl = null;
  try {
    resolvedIndexUrl = new URL(searchIndexRef, baseUrl.href);
  } catch {
    resolvedIndexUrl = null;
  }

  let index = null;
  if (!resolvedIndexUrl) {
    add('search_index', 'failed', `搜索索引地址无效：${searchIndexRef}`);
  } else if (!resolvedIndexUrl.pathname.startsWith(baseUrl.pathname)) {
    add(
      'search_index',
      'failed',
      `搜索索引地址 ${resolvedIndexUrl.pathname} 未保留子路径 ${baseUrl.pathname}`
    );
  } else {
    const indexResponse = await fetchWithTimeout(
      fetchImpl,
      resolvedIndexUrl.href,
      config.timeoutMs
    );
    if (!indexResponse.ok) {
      add(
        'search_index',
        indexResponse.timeout ? 'timeout' : 'failed',
        indexResponse.timeout ? '搜索索引请求超时' : `搜索索引请求失败：${indexResponse.message}`
      );
    } else if (indexResponse.status !== 200) {
      add('search_index', 'failed', `搜索索引返回 HTTP ${indexResponse.status}`);
    } else {
      let parsedIndex = null;
      try {
        parsedIndex = JSON.parse(indexResponse.text);
      } catch {
        parsedIndex = null;
      }
      if (!parsedIndex || typeof parsedIndex !== 'object' || Array.isArray(parsedIndex)) {
        add('search_index', 'failed', '搜索索引不是有效 JSON 对象');
      } else if (
        typeof parsedIndex.schemaVersion !== 'number' ||
        !Array.isArray(parsedIndex.items)
      ) {
        add('search_index', 'failed', '搜索索引缺少 schemaVersion 或 items');
      } else {
        index = parsedIndex;
        add(
          'search_index',
          'ok',
          `索引 ${index.items.length} 条，schemaVersion ${index.schemaVersion}`
        );
      }
    }
  }

  if (!index || !resolvedIndexUrl) {
    add('index_version', 'skipped', '搜索索引不可用');
  } else {
    const computed = computeIndexContentVersion(index);
    const actual = resolvedIndexUrl.searchParams.get('v');
    if (!actual) {
      add('index_version', 'failed', '搜索索引地址缺少内容版本（?v=）');
    } else if (config.expectIndexVersion && actual !== config.expectIndexVersion) {
      add('index_version', 'failed', `期望索引版本 ${config.expectIndexVersion}，实际 ${actual}`);
    } else if (actual !== computed) {
      add('index_version', 'failed', `索引地址版本 ${actual} 与索引内容版本 ${computed} 不一致`);
    } else {
      add('index_version', 'ok', `索引版本 ${actual}`);
    }
  }

  {
    const manifestUrl = new URL(BUILD_MANIFEST_FILE, baseUrl.href);
    if (!manifestUrl.pathname.startsWith(baseUrl.pathname)) {
      add(
        'build_manifest',
        'failed',
        `版本清单地址 ${manifestUrl.pathname} 未保留子路径 ${baseUrl.pathname}`
      );
    } else {
      const manifestResponse = await fetchWithTimeout(
        fetchImpl,
        manifestUrl.href,
        config.timeoutMs
      );
      if (!manifestResponse.ok) {
        add(
          'build_manifest',
          manifestResponse.timeout ? 'timeout' : 'failed',
          manifestResponse.timeout
            ? '版本清单请求超时'
            : `版本清单请求失败：${manifestResponse.message}`
        );
      } else if (manifestResponse.status === 404) {
        add('build_manifest', 'failed', '缺少 menav-build.json 版本清单');
      } else if (manifestResponse.status !== 200) {
        add('build_manifest', 'failed', `版本清单返回 HTTP ${manifestResponse.status}`);
      } else {
        let parsedManifest = null;
        try {
          parsedManifest = JSON.parse(manifestResponse.text);
        } catch {
          parsedManifest = null;
        }
        if (
          !parsedManifest ||
          typeof parsedManifest !== 'object' ||
          Array.isArray(parsedManifest)
        ) {
          add('build_manifest', 'failed', '版本清单不是有效 JSON 对象');
        } else if (isDynamicManifest(parsedManifest)) {
          add('build_manifest', 'skipped', '动态后台版本标记，由 backend:verify 核对');
        } else {
          manifest = parsedManifest;
          const problems = [];
          if (manifest.schemaVersion !== 1) {
            problems.push(`schemaVersion 应为 1，实际 ${String(manifest.schemaVersion)}`);
          }
          if (typeof manifest.buildId !== 'string' || !manifest.buildId.trim()) {
            problems.push('缺少 buildId');
          }
          if (
            typeof manifest.version !== 'string' ||
            manifest.version !== String(runtimeConfig.version)
          ) {
            problems.push(
              `version 为 ${String(manifest.version)}，页面版本为 ${String(runtimeConfig.version)}`
            );
          }
          if (
            manifest.commit !== null &&
            manifest.commit !== undefined &&
            !(typeof manifest.commit === 'string' && /^[0-9a-f]{40}$/i.test(manifest.commit))
          ) {
            problems.push('commit 格式无效');
          }
          if (config.expectCommit && !commitMatches(manifest.commit, config.expectCommit)) {
            problems.push(`期望提交 ${config.expectCommit}，清单提交 ${String(manifest.commit)}`);
          }
          if (typeof manifest.indexVersion !== 'string' || !manifest.indexVersion.trim()) {
            problems.push('缺少 indexVersion');
          } else if (index) {
            const computed = computeIndexContentVersion(index);
            if (manifest.indexVersion !== computed) {
              problems.push(
                `indexVersion ${manifest.indexVersion} 与索引内容版本 ${computed} 不一致`
              );
            }
            if (config.expectIndexVersion && manifest.indexVersion !== config.expectIndexVersion) {
              problems.push(
                `期望索引版本 ${config.expectIndexVersion}，清单为 ${manifest.indexVersion}`
              );
            }
          }
          if (problems.length > 0) {
            add('build_manifest', 'failed', problems.join('；'));
          } else {
            add(
              'build_manifest',
              'ok',
              `构建 ${manifest.buildId}，版本 ${manifest.version}，提交 ${manifest.commit ? String(manifest.commit).slice(0, 12) : '未知'}，索引 ${manifest.indexVersion}`
            );
          }
        }
      }
    }
  }

  if (!index) {
    add('search', 'skipped', '搜索索引不可用');
  } else {
    const needle = config.query.toLowerCase();
    const match = index.items.find((item) => itemMatchesQuery(item, needle));
    if (match) {
      add('search', 'ok', `${config.query} 命中「${match.title || match.url || '未命名条目'}」`);
    } else {
      add(
        'search',
        'failed',
        `搜索索引中没有与 ${config.query} 匹配的条目；自定义站请用 --query 指定确实存在的词`
      );
    }
  }

  const assetRefs = extractAssetRefs(home.text);
  if (assetRefs.length === 0) {
    add('subpath_assets', 'skipped', '首页没有本地相对资源');
  } else {
    let assetFailure = null;
    let checked = 0;
    for (const ref of assetRefs) {
      let resolved;
      try {
        resolved = new URL(ref, baseUrl.href);
      } catch {
        assetFailure = { status: 'failed', detail: `资源地址无效：${ref}` };
        break;
      }
      if (!resolved.pathname.startsWith(baseUrl.pathname)) {
        assetFailure = {
          status: 'failed',
          detail: `资源 ${ref} 解析到 ${resolved.pathname}，未保留子路径 ${baseUrl.pathname}`,
        };
        break;
      }
      const assetResponse = await fetchWithTimeout(fetchImpl, resolved.href, config.timeoutMs);
      if (!assetResponse.ok) {
        assetFailure = assetResponse.timeout
          ? { status: 'timeout', detail: `资源 ${ref} 请求超时` }
          : { status: 'failed', detail: `资源 ${ref} 请求失败：${assetResponse.message}` };
        break;
      }
      if (assetResponse.status !== 200) {
        assetFailure = {
          status: 'failed',
          detail: `资源 ${ref} 返回 HTTP ${assetResponse.status}`,
        };
        break;
      }
      checked += 1;
    }
    if (assetFailure) add('subpath_assets', assetFailure.status, assetFailure.detail);
    else
      add('subpath_assets', 'ok', `${checked} 个本地资源均可访问且位于子路径 ${baseUrl.pathname}`);
  }

  {
    const stylesheets = extractStylesheetHrefs(home.text);
    const localFontSheets = stylesheets.filter(
      (href) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href) && /(?:^|\/)assets\/fonts\//i.test(href)
    );
    const externalFontSheets = stylesheets.filter((href) => /^https?:\/\//i.test(href));
    if (localFontSheets.length === 0 && externalFontSheets.length === 0) {
      add('theme_fonts', 'skipped', '站点未引用主题字体样式（使用系统字体或未配置）');
    } else if (localFontSheets.length === 0) {
      const hosts = [
        ...new Set(
          externalFontSheets.map((href) => {
            try {
              return new URL(href).host;
            } catch {
              return href;
            }
          })
        ),
      ];
      add('theme_fonts', 'skipped', `主题字体使用外部样式（${hosts.join('、')}），未做离线核对`);
    } else {
      let failure = null;
      let checked = 0;
      let totalFonts = 0;
      for (const sheetRef of localFontSheets) {
        let sheetUrl;
        try {
          sheetUrl = new URL(sheetRef, baseUrl.href);
        } catch {
          failure = { status: 'failed', detail: `字体样式地址无效：${sheetRef}` };
          break;
        }
        if (!sheetUrl.pathname.startsWith(baseUrl.pathname)) {
          failure = {
            status: 'failed',
            detail: `字体样式 ${sheetRef} 解析到 ${sheetUrl.pathname}，未保留子路径 ${baseUrl.pathname}`,
          };
          break;
        }
        const sheetResponse = await fetchWithTimeout(fetchImpl, sheetUrl.href, config.timeoutMs);
        if (!sheetResponse.ok) {
          failure = sheetResponse.timeout
            ? { status: 'timeout', detail: `字体样式 ${sheetRef} 请求超时` }
            : {
                status: 'failed',
                detail: `字体样式 ${sheetRef} 请求失败：${sheetResponse.message}`,
              };
          break;
        }
        if (sheetResponse.status !== 200) {
          failure = {
            status: 'failed',
            detail: `字体样式 ${sheetRef} 返回 HTTP ${sheetResponse.status}`,
          };
          break;
        }
        const fontUrls = extractCssUrls(sheetResponse.text).filter((url) =>
          FONT_EXTENSION_PATTERN.test(url)
        );
        if (fontUrls.length === 0) {
          failure = { status: 'failed', detail: `字体样式 ${sheetRef} 未引用字体文件` };
          break;
        }
        totalFonts += fontUrls.length;
        for (const fontRef of fontUrls.slice(0, MAX_FONT_CHECKS)) {
          let fontUrl;
          try {
            fontUrl = new URL(fontRef, sheetUrl.href);
          } catch {
            failure = { status: 'failed', detail: `字体地址无效：${fontRef}` };
            break;
          }
          if (!fontUrl.pathname.startsWith(baseUrl.pathname)) {
            failure = {
              status: 'failed',
              detail: `字体 ${fontRef} 解析到 ${fontUrl.pathname}，未保留子路径 ${baseUrl.pathname}`,
            };
            break;
          }
          const fontResponse = await fetchWithTimeout(fetchImpl, fontUrl.href, config.timeoutMs);
          if (!fontResponse.ok) {
            failure = fontResponse.timeout
              ? { status: 'timeout', detail: `字体 ${fontRef} 请求超时` }
              : { status: 'failed', detail: `字体 ${fontRef} 请求失败：${fontResponse.message}` };
            break;
          }
          if (fontResponse.status !== 200) {
            failure = {
              status: 'failed',
              detail: `字体 ${fontRef} 返回 HTTP ${fontResponse.status}`,
            };
            break;
          }
          checked += 1;
        }
        if (failure) break;
      }
      if (failure) add('theme_fonts', failure.status, failure.detail);
      else
        add(
          'theme_fonts',
          'ok',
          `已核对 ${checked} 个字体资源（共 ${totalFonts} 个，保留子路径 ${baseUrl.pathname}）`
        );
    }
  }

  if (config.skipBrowser) {
    add('browser', 'skipped', '已通过 --no-browser 跳过浏览器验收');
  } else {
    const browserCheck = deps.browserCheck || runBrowserCheck;
    let browserOutcome;
    try {
      browserOutcome = await browserCheck({
        url: baseUrl.href,
        page: config.page,
        query: config.query,
        timeoutMs: config.timeoutMs,
        homePageId: extractHomePageId(runtimeConfig),
      });
    } catch (error) {
      browserOutcome = {
        status: 'failed',
        detail: `浏览器验收异常：${error && error.message ? error.message : String(error)}`,
      };
    }
    const status = browserOutcome && browserOutcome.status ? browserOutcome.status : 'failed';
    const detail = browserOutcome && browserOutcome.detail ? browserOutcome.detail : '';
    if (status === 'ok') {
      add('browser', 'ok', detail || '浏览器验收通过');
    } else if (status === 'skipped') {
      if (config.requireBrowser) {
        add('browser', 'failed', `要求浏览器验收但未运行：${detail || '浏览器不可用'}`);
      } else {
        add('browser', 'skipped', detail || '浏览器不可用');
      }
    } else if (status === 'timeout') {
      add('browser', 'timeout', detail || '浏览器验收超时');
    } else {
      add('browser', 'failed', detail || '浏览器验收失败');
    }
  }

  return finalize();
}

module.exports = {
  CHECK_ORDER,
  BUILD_MANIFEST_FILE,
  commitMatches,
  computeIndexContentVersion,
  extractCssUrls,
  extractRuntimeConfig,
  extractStylesheetHrefs,
  extractPageIds,
  hasPageStructure,
  normalizeBaseUrl,
  verifySite,
};
