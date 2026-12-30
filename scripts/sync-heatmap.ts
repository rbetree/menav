/* eslint-disable no-console */
const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');

import { loadConfig } from '../src/lib/config/index.ts';
import { extractYearlyContributionsInnerHtml } from '../src/lib/github/contributions.ts';
import { createLogger, isVerbose, startTimer } from '../src/lib/logging/logger.ts';
import {
  buildSourceStatus,
  normalizeSourceStatuses,
  sanitizeDiagnosticError,
  sanitizeDiagnosticUrl,
} from '../src/lib/cache/source-status.ts';
import type { SourceStatus } from '../src/lib/cache/source-status.ts';

const log = createLogger('sync:heatmap');

type ConfigLike = {
  site?: {
    github?: {
      username?: unknown;
      fetch?: Partial<HeatmapSettings['fetch']>;
      [key: string]: unknown;
    };
  };
  navigation?: Array<{ id?: unknown }>;
  pages?: Record<string, unknown>;
  [key: string]: unknown;
};

type HeatmapSettings = {
  enabled: boolean;
  cacheDir: string;
  fetch: {
    timeoutMs: number;
    userAgent: string;
  };
};

type ProjectPage = {
  pageId: string;
  page: Record<string, unknown>;
};

type FetchTextOptions = {
  timeoutMs: number;
  headers: Record<string, string>;
};

type SyncSourceReport = {
  name: string;
  url?: string;
  result: 'success' | 'failed' | 'skipped';
  error?: string;
  fallback?: boolean;
  lastSuccessAt?: string | null;
  lastAttemptAt?: string;
};

type SyncReport = {
  script: string;
  success: number;
  failed: number;
  skipped: number;
  cacheWritten: boolean;
  sources: SyncSourceReport[];
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function appendSyncReport(report: SyncReport): void {
  const reportPath = process.env.MENAV_SYNC_REPORT;
  if (!reportPath) return;
  try {
    fs.appendFileSync(reportPath, `${JSON.stringify(report)}\n`, 'utf8');
  } catch {
    // 报告写入失败不应影响同步结果
  }
}

const DEFAULT_SETTINGS = {
  enabled: true,
  cacheDir: 'dev',
  fetch: {
    timeoutMs: 10_000,
    userAgent: 'MeNavHeatmapSync/1.0',
  },
};

function parseBooleanEnv(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes' || v === 'y') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'n') return false;
  return fallback;
}

function parseIntegerEnv(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) ? n : fallback;
}

function getSettings(config: ConfigLike): HeatmapSettings {
  const fromConfig =
    config && config.site && config.site.github && typeof config.site.github === 'object'
      ? config.site.github
      : {};

  const merged = {
    ...DEFAULT_SETTINGS,
    ...fromConfig,
    fetch: {
      ...DEFAULT_SETTINGS.fetch,
      ...(fromConfig.fetch || {}),
    },
  };

  merged.enabled = parseBooleanEnv(process.env.HEATMAP_ENABLED, merged.enabled);

  // 复用 projects 的 cacheDir，保持所有 dev 缓存在同一目录
  merged.cacheDir = process.env.PROJECTS_CACHE_DIR
    ? String(process.env.PROJECTS_CACHE_DIR)
    : merged.cacheDir;

  merged.fetch.timeoutMs = parseIntegerEnv(
    process.env.HEATMAP_FETCH_TIMEOUT,
    merged.fetch.timeoutMs
  );
  merged.fetch.timeoutMs = Math.max(1_000, merged.fetch.timeoutMs);

  return merged;
}

function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

function findProjectsPages(config: ConfigLike): ProjectPage[] {
  const pages: ProjectPage[] = [];
  const nav = Array.isArray(config.navigation) ? config.navigation : [];
  nav.forEach((item) => {
    const pageId = item && item.id ? String(item.id) : '';
    const page = pageId && config.pages ? config.pages[pageId] : config[pageId];
    if (!pageId || !page) return;
    if (!page || typeof page !== 'object') return;
    const pageRecord = page as Record<string, unknown>;
    const templateName = pageRecord.template ? String(pageRecord.template) : pageId;
    if (templateName !== 'projects') return;
    pages.push({ pageId, page: pageRecord });
  });
  return pages;
}

function getGithubUsernameFromConfig(config: ConfigLike): string {
  const username =
    config && config.site && config.site.github && config.site.github.username
      ? String(config.site.github.username).trim()
      : '';
  return username;
}

async function fetchTextWithTimeout(
  url: string,
  { timeoutMs, headers }: FetchTextOptions
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

function loadHeatmapCacheFile(cachePath: string): {
  exists: boolean;
  payload: Record<string, unknown> | null;
  sources: SourceStatus[];
} {
  try {
    if (!fs.existsSync(cachePath)) return { exists: false, payload: null, sources: [] };
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') {
      return { exists: false, payload: null, sources: [] };
    }
    const generatedAt = typeof parsed.generatedAt === 'string' ? parsed.generatedAt : undefined;
    let sources = normalizeSourceStatuses(parsed.sources, generatedAt);
    if (!sources.length) {
      const sourceUrl = typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : '';
      sources = normalizeSourceStatuses([
        {
          name: 'github-contributions',
          url: sourceUrl,
          result: 'success',
          lastSuccessAt: generatedAt,
          lastAttemptAt: generatedAt,
        },
      ]);
    }
    return { exists: true, payload: parsed, sources };
  } catch {
    return { exists: false, payload: null, sources: [] };
  }
}

function writeHeatmapCacheFile(cachePath: string, payload: unknown): void {
  ensureDir(path.dirname(cachePath));
  fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2), 'utf8');
}

function reportHeatmapFailure(
  pages: ProjectPage[],
  cacheBaseDir: string,
  username: string,
  url: string,
  errorMessage: string
): void {
  const attemptedAt = new Date().toISOString();
  let lastSuccessAt: string | null = null;
  let fallback = false;

  for (const { pageId } of pages) {
    const cachePath = path.join(cacheBaseDir, `${pageId}.heatmap-cache.json`);
    const previous = loadHeatmapCacheFile(cachePath);
    if (!previous.exists || !previous.payload) continue;
    // 用户名变更后旧缓存属于已移除来源，不再沿用。
    if (String(previous.payload.username || '').trim() !== username) continue;

    const status = buildSourceStatus({
      name: 'github-contributions',
      url,
      previous: previous.sources[0] ?? null,
      result: 'failed',
      attemptedAt,
    });
    writeHeatmapCacheFile(cachePath, { ...previous.payload, sources: [status] });
    if (status.lastSuccessAt) {
      fallback = true;
      lastSuccessAt = lastSuccessAt ?? status.lastSuccessAt;
    } else if (previous.payload.html) {
      fallback = true;
    }
    log.warn('保留上次贡献热力图缓存', {
      page: pageId,
      cache: cachePath,
      lastSuccessAt: status.lastSuccessAt,
    });
  }

  appendSyncReport({
    script: 'heatmap',
    success: 0,
    failed: 1,
    skipped: 0,
    cacheWritten: false,
    sources: [
      {
        name: 'github-contributions',
        url: sanitizeDiagnosticUrl(url) || undefined,
        result: 'failed',
        lastSuccessAt,
        lastAttemptAt: attemptedAt,
        ...(fallback ? { fallback: true } : {}),
        error: sanitizeDiagnosticError(errorMessage),
      },
    ],
  });
}

async function main() {
  const elapsedMs = startTimer();
  const config = loadConfig() as ConfigLike;
  const settings = getSettings(config);

  log.info('开始');

  if (!settings.enabled) {
    log.ok('heatmap 同步已禁用，跳过', { env: 'HEATMAP_ENABLED=false' });
    return;
  }

  const username = getGithubUsernameFromConfig(config);
  if (!username) {
    log.ok('未配置 site.github.username，跳过');
    return;
  }

  const pages = findProjectsPages(config);
  if (!pages.length) {
    log.ok('未找到 template=projects 的页面，跳过同步');
    return;
  }

  const cacheBaseDir = path.isAbsolute(settings.cacheDir)
    ? settings.cacheDir
    : path.join(process.cwd(), settings.cacheDir);
  ensureDir(cacheBaseDir);

  const url = `https://github.com/users/${encodeURIComponent(username)}/contributions`;
  const headers = {
    'user-agent': settings.fetch.userAgent,
    accept: 'text/html',
  };

  let html;
  try {
    html = await fetchTextWithTimeout(url, { timeoutMs: settings.fetch.timeoutMs, headers });
  } catch (error) {
    reportHeatmapFailure(pages, cacheBaseDir, username, url, getErrorMessage(error));
    log.warn('获取 GitHub contributions 失败（best-effort）', {
      url: sanitizeDiagnosticUrl(url),
      message: sanitizeDiagnosticError(getErrorMessage(error)),
    });
    return;
  }

  const innerHtml = extractYearlyContributionsInnerHtml(html);
  if (!innerHtml) {
    reportHeatmapFailure(pages, cacheBaseDir, username, url, '贡献图 HTML 解析失败');
    log.warn('解析 contributions HTML 失败（best-effort）', {
      url: sanitizeDiagnosticUrl(url),
      username,
    });
    return;
  }

  const attemptedAt = new Date().toISOString();
  for (const { pageId } of pages) {
    const cachePath = path.join(cacheBaseDir, `${pageId}.heatmap-cache.json`);
    const previous = loadHeatmapCacheFile(cachePath);
    const previousSource =
      previous.exists && String(previous.payload?.username || '').trim() === username
        ? (previous.sources[0] ?? null)
        : null;
    const status = buildSourceStatus({
      name: 'github-contributions',
      url,
      previous: previousSource,
      result: 'success',
      attemptedAt,
    });
    const payload = {
      version: '1.0',
      pageId,
      generatedAt: attemptedAt,
      username,
      sourceUrl: sanitizeDiagnosticUrl(url),
      html: innerHtml,
      sources: [status],
    };
    writeHeatmapCacheFile(cachePath, payload);
    log.ok('写入 heatmap 缓存', { page: pageId, cache: cachePath });
  }

  appendSyncReport({
    script: 'heatmap',
    success: 1,
    failed: 0,
    skipped: 0,
    cacheWritten: true,
    sources: [
      {
        name: 'github-contributions',
        url: sanitizeDiagnosticUrl(url) || undefined,
        result: 'success',
        lastSuccessAt: attemptedAt,
        lastAttemptAt: attemptedAt,
      },
    ],
  });

  log.ok('完成', { ms: elapsedMs(), pages: pages.length, username });
}

if (require.main === module) {
  main().catch((error) => {
    appendSyncReport({
      script: 'heatmap',
      success: 0,
      failed: 1,
      skipped: 0,
      cacheWritten: false,
      sources: [
        {
          name: 'heatmap',
          result: 'failed',
          lastSuccessAt: null,
          lastAttemptAt: new Date().toISOString(),
          error: sanitizeDiagnosticError(getErrorMessage(error)),
        },
      ],
    });
    log.error('执行异常（best-effort，不阻断后续 build）', {
      message: sanitizeDiagnosticError(getErrorMessage(error)),
    });
    if (isVerbose() && error instanceof Error && error.stack) console.error(error.stack);
    process.exitCode = 0; // best-effort：不阻断后续 build
  });
}

module.exports = {
  getSettings,
  getGithubUsernameFromConfig,
};
