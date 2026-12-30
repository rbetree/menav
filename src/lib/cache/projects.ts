import type { CategoryItem } from '../../types/page';
import type { RepoMeta } from '../../types/card';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeContributionsHtml } from '../github/contributions.ts';
import { createLogger } from '../logging/logger.ts';
import {
  collectFailedSources,
  collectStaleSources,
  normalizeSourceStatuses,
} from './source-status.ts';
import type { SourceNotice, SourceStatus } from './source-status.ts';

type RenderConfigLike = {
  snapshot?: { cacheDir?: string };
  site?: {
    github?: {
      username?: unknown;
      heatmapColor?: unknown;
      cacheDir?: unknown;
    };
  };
};

type ProjectsHeatmapCachePayload = {
  pageId?: unknown;
  username?: unknown;
  html?: unknown;
  generatedAt?: unknown;
  sourceUrl?: unknown;
  sources?: unknown;
};

type ProjectsRepoCachePayload = {
  pageId?: unknown;
  generatedAt?: unknown;
  sources?: unknown;
  repos?: Array<{
    url?: unknown;
    language?: unknown;
    languageColor?: unknown;
    stars?: unknown;
    forks?: unknown;
  } | null>;
};

type ProjectsHeatmapCache = {
  username: string;
  html: string;
  meta: {
    pageId: unknown;
    generatedAt: unknown;
    sourceUrl: unknown;
    username: string;
    sources: SourceStatus[];
    staleSources: SourceNotice[];
    failedSources: SourceNotice[];
  };
};

type ProjectsRepoCache = {
  map: Map<string, RepoMeta>;
  meta: {
    pageId: unknown;
    generatedAt: unknown;
    sources: SourceStatus[];
    staleSources: SourceNotice[];
    failedSources: SourceNotice[];
  };
};

type CategoryNode = CategoryItem & {
  sites?: Array<Record<string, unknown>>;
  subcategories?: CategoryNode[];
  groups?: CategoryNode[];
  subgroups?: CategoryNode[];
};

const log = createLogger('cache:projects');

function getProjectsCacheDir(config: RenderConfigLike | null | undefined): string {
  if (config?.snapshot?.cacheDir) return config.snapshot.cacheDir;
  const cacheDirFromEnv = process.env.PROJECTS_CACHE_DIR
    ? String(process.env.PROJECTS_CACHE_DIR)
    : '';
  const cacheDirFromConfig = config?.site?.github?.cacheDir
    ? String(config.site.github.cacheDir)
    : '';
  return cacheDirFromEnv || cacheDirFromConfig || 'dev';
}

function resolveCachePath(
  pageId: string,
  config: RenderConfigLike | null | undefined,
  suffix: string
) {
  const cacheDir = getProjectsCacheDir(config);
  const cacheBaseDir = path.isAbsolute(cacheDir) ? cacheDir : path.join(process.cwd(), cacheDir);
  return path.join(cacheBaseDir, `${pageId}.${suffix}.json`);
}

function tryLoadProjectsHeatmapCache(
  pageId: string,
  config: RenderConfigLike | null | undefined,
  expectedUsername?: string
): ProjectsHeatmapCache | null {
  if (!pageId) return null;

  const cachePath = resolveCachePath(pageId, config, 'heatmap-cache');
  if (!fs.existsSync(cachePath)) return null;

  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as ProjectsHeatmapCachePayload | null;
    if (!parsed || typeof parsed !== 'object') return null;

    const username = parsed.username ? String(parsed.username).trim() : '';
    const html = parsed.html ? String(parsed.html) : '';
    if (!username || !html) return null;

    const expected =
      expectedUsername !== undefined
        ? String(expectedUsername).trim()
        : getGithubUsernameFromConfig(config);
    // 配置已移除或更换用户名时，旧来源的缓存不再复用。
    if (!expected || username !== expected) return null;

    // 缓存由 sync 脚本写盘时已消毒，但读取端位于渲染边界，统一在此二次消毒，
    // 确保无论缓存来源如何，注入 DOM 前必经白名单过滤（纵深防御）
    const safeHtml = sanitizeContributionsHtml(html);
    if (!safeHtml) return null;

    const generatedAt = parsed.generatedAt || '';
    const generatedAtText = typeof generatedAt === 'string' ? generatedAt : '';
    let sources = normalizeSourceStatuses(parsed.sources, generatedAtText);
    if (!sources.length) {
      sources = normalizeSourceStatuses([
        {
          name: 'github-contributions',
          url: parsed.sourceUrl || '',
          result: 'success',
          lastSuccessAt: generatedAtText,
          lastAttemptAt: generatedAtText,
        },
      ]);
    }

    return {
      username,
      html: safeHtml,
      meta: {
        pageId: parsed.pageId || pageId,
        generatedAt,
        sourceUrl: parsed.sourceUrl || '',
        username,
        sources,
        staleSources: collectStaleSources(sources),
        failedSources: collectFailedSources(sources),
      },
    };
  } catch {
    log.warn('heatmap 缓存读取失败，将降级为运行时加载', { path: cachePath });
    return null;
  }
}

function tryLoadProjectsRepoCache(
  pageId: string,
  config: RenderConfigLike | null | undefined
): ProjectsRepoCache | null {
  if (!pageId) return null;

  const cachePath = resolveCachePath(pageId, config, 'repo-cache');
  if (!fs.existsSync(cachePath)) return null;

  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as ProjectsRepoCachePayload | null;
    if (!parsed || typeof parsed !== 'object') return null;

    const repos = Array.isArray(parsed.repos) ? parsed.repos : [];
    const map = new Map<string, RepoMeta>();
    repos.forEach((repo) => {
      const url = repo?.url ? String(repo.url) : '';
      if (!url) return;
      map.set(url, {
        language: repo?.language ? String(repo.language) : '',
        languageColor: repo?.languageColor ? String(repo.languageColor) : '',
        stars: Number.isFinite(repo?.stars) ? (repo?.stars as number) : null,
        forks: Number.isFinite(repo?.forks) ? (repo?.forks as number) : null,
      });
    });

    const generatedAt = parsed.generatedAt || '';
    const generatedAtText = typeof generatedAt === 'string' ? generatedAt : '';
    let sources = normalizeSourceStatuses(parsed.sources, generatedAtText);
    if (!sources.length && map.size > 0) {
      sources = normalizeSourceStatuses(
        [...map.keys()].map((url) => ({
          name: url,
          url,
          result: 'success',
          lastSuccessAt: generatedAtText,
          lastAttemptAt: generatedAtText,
        }))
      );
    }

    return {
      map,
      meta: {
        pageId: parsed.pageId || pageId,
        generatedAt,
        sources,
        staleSources: collectStaleSources(sources),
        failedSources: collectFailedSources(sources),
      },
    };
  } catch {
    log.warn('projects 缓存读取失败，将仅展示标题与描述', { path: cachePath });
    return null;
  }
}

function normalizeGithubRepoUrl(url: unknown): string {
  if (!url) return '';
  try {
    const parsed = new URL(String(url));
    if (parsed.hostname.toLowerCase() !== 'github.com') return '';
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return '';
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, '');
    if (!owner || !repo) return '';
    return `https://github.com/${owner}/${repo}`;
  } catch {
    return '';
  }
}

function applyRepoMetaToCategories(
  categories: CategoryItem[] | null | undefined,
  repoMetaMap: Map<string, RepoMeta> | null | undefined
): void {
  if (!Array.isArray(categories) || !(repoMetaMap instanceof Map)) return;

  const walk = (node: CategoryNode | null | undefined): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.subcategories)) node.subcategories.forEach(walk);
    if (Array.isArray(node.groups)) node.groups.forEach(walk);
    if (Array.isArray(node.subgroups)) node.subgroups.forEach(walk);

    for (const key of ['sites', 'items'] as const) {
      if (!Array.isArray(node[key])) continue;
      node[key].forEach((site) => {
        if (!site || typeof site !== 'object' || !site.url) return;
        const canonical = normalizeGithubRepoUrl(site.url);
        if (!canonical) return;
        const meta = repoMetaMap.get(canonical);
        if (!meta) return;

        site.language = meta.language || '';
        site.languageColor = meta.languageColor || '';
        site.stars = meta.stars;
        site.forks = meta.forks;
      });
    }
  };

  categories.forEach((category) => walk(category as CategoryNode));
}

function normalizeGithubHeatmapColor(input: unknown): string {
  const raw = String(input || '')
    .trim()
    .replace(/^#/, '');
  const color = raw.toLowerCase();
  if (/^[0-9a-f]{6}$/.test(color)) return color;
  if (/^[0-9a-f]{3}$/.test(color)) return color;
  return '339af0';
}

function getGithubUsernameFromConfig(config: RenderConfigLike | null | undefined): string {
  const username = config?.site?.github?.username ? String(config.site.github.username).trim() : '';
  return username;
}

function buildProjectsMeta(config: RenderConfigLike | null | undefined): {
  heatmap: {
    username: string;
    profileUrl: string;
    imageUrl: string;
    color: string;
    html?: string;
    generatedAt?: unknown;
    sourceUrl?: unknown;
  };
} | null {
  const username = getGithubUsernameFromConfig(config);
  if (!username) return null;

  const color = normalizeGithubHeatmapColor(config?.site?.github?.heatmapColor || '339af0');

  return {
    heatmap: {
      username,
      profileUrl: `https://github.com/${username}`,
      imageUrl: `https://ghchart.rshah.org/${color}/${username}`,
      color,
    },
  };
}

export {
  tryLoadProjectsRepoCache,
  tryLoadProjectsHeatmapCache,
  applyRepoMetaToCategories,
  buildProjectsMeta,
  getGithubUsernameFromConfig,
  normalizeGithubRepoUrl,
};
