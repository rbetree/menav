import type { ResolvedConfig } from '../../types/config';
import type { SiteExternalData } from '../../types/model';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildArticlesCategoriesByPageCategories,
  tryLoadArticlesFeedCache,
} from '../cache/articles.ts';
import {
  buildProjectsMeta,
  getGithubUsernameFromConfig,
  normalizeGithubRepoUrl,
  tryLoadProjectsHeatmapCache,
  tryLoadProjectsRepoCache,
} from '../cache/projects.ts';
import {
  collectFailedSources,
  collectStaleSources,
  mergeSourceStatuses,
  normalizeSourceStatuses,
} from '../cache/source-status.ts';
import { renderMarkdownToHtml } from '../content/markdown.ts';
import { ConfigError } from '../errors.ts';
import { getPageConfigUpdatedAtMeta } from '../site-data/page-meta.ts';
import { sanitizeContributionsHtml } from '../github/contributions.ts';
import type { RepoMeta } from '../../types/card';
import type { SiteItem } from '../../types/site';
import { collectSitesRecursively, normalizeUrlKey } from '../site-data/sites.ts';

type ProjectRepoCache = ReturnType<typeof tryLoadProjectsRepoCache>;

// 与 sync-articles 的来源收集顺序一致：优先 sites，其次递归 categories。
function collectArticleSourceUrlSet(page: unknown): Set<string> {
  const record = page && typeof page === 'object' ? (page as Record<string, unknown>) : null;
  const sites: unknown[] = [];
  if (record && Array.isArray(record.sites)) {
    record.sites.forEach((site) => {
      if (site && typeof site === 'object') sites.push(site);
    });
  } else if (record && Array.isArray(record.categories)) {
    record.categories.forEach((category) => collectSitesRecursively(category, sites));
  }

  return new Set(
    sites
      .map((site) => normalizeUrlKey((site as SiteItem).url))
      .filter((url): url is string => Boolean(url))
  );
}

function collectProjectRepoUrlSet(page: unknown): Set<string> {
  const record = page && typeof page === 'object' ? (page as Record<string, unknown>) : null;
  const sites: unknown[] = [];
  if (record && Array.isArray(record.categories)) {
    record.categories.forEach((category) => collectSitesRecursively(category, sites));
  }
  const urls = new Set<string>();
  sites.forEach((site) => {
    if (!site || typeof site !== 'object') return;
    const canonical = normalizeGithubRepoUrl((site as SiteItem).url);
    if (canonical) urls.add(normalizeUrlKey(canonical));
  });
  return urls;
}

function readContentPage(pageId: string, page: Record<string, unknown>, config: ResolvedConfig) {
  const content =
    page && page.content && typeof page.content === 'object'
      ? (page.content as { file?: unknown; markdown?: unknown })
      : null;
  if (typeof content?.markdown === 'string') {
    return {
      file: content.file ? String(content.file) : '',
      html: renderMarkdownToHtml(content.markdown, {
        allowedSchemes: config.site?.security?.allowedSchemes,
      }),
    };
  }
  if (config.snapshot) throw new ConfigError(`快照内容页缺少内嵌 Markdown：${pageId}`);
  const file = content && content.file ? String(content.file).trim() : '';
  if (!file) {
    throw new ConfigError(`内容页缺少 content.file：${pageId}`, [
      `请在 config/*/pages/${pageId}.yml 中配置：`,
      'template: content',
      'content:',
      '  file: path/to/file.md',
    ]);
  }

  const normalized = file.replace(/\\/g, '/');
  const absPath = path.isAbsolute(normalized)
    ? path.normalize(normalized)
    : path.join(process.cwd(), normalized.replace(/^\//, ''));
  if (!fs.existsSync(absPath)) {
    throw new ConfigError(`内容页 markdown 文件不存在：${pageId}`, [
      `检查路径是否正确：${file}`,
      '提示：路径相对于仓库根目录（process.cwd()）解析',
    ]);
  }

  const markdownText = fs.readFileSync(absPath, 'utf8');
  return {
    file: normalized,
    html: renderMarkdownToHtml(markdownText, {
      allowedSchemes: config.site?.security?.allowedSchemes,
    }),
  };
}

function collectSiteExternalData(config: ResolvedConfig): SiteExternalData {
  const externalData: SiteExternalData = {
    articles: {},
    content: {},
    pageMeta: {},
    projects: {},
  };

  if (config.snapshot) {
    const stored = config.snapshot.externalData as SiteExternalData;
    const cacheDir = config.snapshot.cacheDir;
    const refreshedConfig = cacheDir ? { snapshot: { cacheDir } } : null;
    for (const nav of config.navigation) {
      const page = config.pages[nav.id];
      const template = page?.template || nav.id;
      if (template === 'content' && page)
        externalData.content![nav.id] = readContentPage(nav.id, page, config);
      if (template === 'articles') {
        const baseline = stored.articles?.[nav.id] ?? { items: [], meta: null };
        const baselineMeta =
          baseline.meta && typeof baseline.meta === 'object'
            ? (baseline.meta as Record<string, unknown>)
            : null;
        const fresh = refreshedConfig ? tryLoadArticlesFeedCache(nav.id, refreshedConfig) : null;
        const sourceUrls = collectArticleSourceUrlSet(page);
        const baselineSources = normalizeSourceStatuses(baselineMeta?.sources);
        const freshHasStatuses = Boolean(fresh && Array.isArray(fresh.meta?.successfulSourceUrls));
        const sources = freshHasStatuses
          ? mergeSourceStatuses(normalizeSourceStatuses(fresh?.meta?.sources), baselineSources)
          : baselineSources;
        const staleSources = collectStaleSources(sources, sourceUrls);
        const failedSources = collectFailedSources(sources, sourceUrls);
        const baseMeta = fresh?.meta ?? baselineMeta;
        const mergedMeta = baseMeta ? { ...baseMeta, sources, staleSources, failedSources } : null;
        // 已删除的订阅源不再回退；成功空 feed 清空该来源，失败来源保留 D1 的文章。
        const retained = baseline.items.filter((item) =>
          sourceUrls.has(normalizeUrlKey(item.sourceUrl))
        );
        if (fresh && (fresh.items.length || Number(fresh.meta.successSites) > 0)) {
          const sourceStatuses = fresh.meta.successfulSourceUrls;
          const hasStatuses = Array.isArray(sourceStatuses);
          const successful = new Set((sourceStatuses ?? []).map(normalizeUrlKey));
          const byUrl = new Map<string, SiteItem>();
          for (const item of retained)
            if (!hasStatuses || !successful.has(normalizeUrlKey(item.sourceUrl)))
              byUrl.set(String(item.url), item);
          // 仅成功来源覆盖 D1，失败来源沿用 baseline，避免静态缓存回退数据覆盖 D1。
          for (const item of fresh.items) {
            const key = normalizeUrlKey(item.sourceUrl);
            if (!sourceUrls.has(key)) continue;
            if (hasStatuses && !successful.has(key)) continue;
            byUrl.set(item.url, item);
          }
          const limit = Math.max(1, Math.min(500, Number(config.site?.rss?.articles?.total) || 50));
          const date = (item: SiteItem) => Date.parse(String(item.publishedAt ?? '')) || 0;
          const items = [...byUrl.values()].sort((a, b) => date(b) - date(a)).slice(0, limit);
          externalData.articles![nav.id] = {
            items,
            meta: { ...(mergedMeta || {}), total: items.length },
          };
        } else {
          externalData.articles![nav.id] = { ...baseline, items: retained, meta: mergedMeta };
        }
      }
      if (template === 'bookmarks')
        externalData.pageMeta![nav.id] = {
          updatedAt: config.snapshot.updatedAt,
          updatedAtSource: 'D1',
        };
      if (template === 'projects') {
        const project = stored.projects?.[nav.id];
        const username = getGithubUsernameFromConfig(config);
        const freshHeatmap = refreshedConfig
          ? tryLoadProjectsHeatmapCache(nav.id, refreshedConfig, username)
          : null;
        const freshRepos = refreshedConfig
          ? tryLoadProjectsRepoCache(nav.id, refreshedConfig)
          : null;
        const repoUrls = collectProjectRepoUrlSet(page);
        const baselineRepos = project?.repoMetaMap
          ? new Map(Object.entries(project.repoMetaMap) as [string, RepoMeta][])
          : new Map<string, RepoMeta>();
        for (const [url, meta] of freshRepos?.map ?? []) baselineRepos.set(url, meta);

        const baselineRepoSources = normalizeSourceStatuses(project?.repoSources);
        const repoSources = freshRepos
          ? mergeSourceStatuses(freshRepos.meta.sources, baselineRepoSources)
          : baselineRepoSources;

        const baselineHeatmapSources = normalizeSourceStatuses(
          project?.heatmap?.sources ?? project?.heatmap?.meta?.sources
        );
        const heatmapSources = freshHeatmap
          ? mergeSourceStatuses(freshHeatmap.meta.sources, baselineHeatmapSources)
          : baselineHeatmapSources;
        const heatmapStale = collectStaleSources(heatmapSources);
        const heatmapFailed = collectFailedSources(heatmapSources);
        const baselineHeatmapUsername = project?.heatmap?.meta?.username
          ? String(project.heatmap.meta.username)
          : '';
        const baselineHeatmap =
          project?.heatmap && (!baselineHeatmapUsername || baselineHeatmapUsername === username)
            ? { ...project.heatmap, html: sanitizeContributionsHtml(project.heatmap.html) }
            : null;
        const heatmapEntry = freshHeatmap
          ? {
              html: freshHeatmap.html,
              meta: {
                ...freshHeatmap.meta,
                sources: heatmapSources,
                staleSources: heatmapStale,
                failedSources: heatmapFailed,
              },
              sources: heatmapSources,
            }
          : baselineHeatmap
            ? {
                ...baselineHeatmap,
                meta: {
                  ...(baselineHeatmap.meta || {}),
                  sources: heatmapSources,
                  staleSources: heatmapStale,
                  failedSources: heatmapFailed,
                },
                sources: heatmapSources,
              }
            : null;
        externalData.projects![nav.id] = {
          heatmap: heatmapEntry,
          repoMetaMap: baselineRepos,
          repoSources,
          repoStaleSources: collectStaleSources(repoSources, repoUrls),
          repoFailedSources: collectFailedSources(repoSources, repoUrls),
          hasRepoSource: repoUrls.size > 0,
        };
      }
    }
    return externalData;
  }

  config.navigation.forEach((nav) => {
    const pageId = String(nav.id).trim();
    const page = config.pages[pageId] as Record<string, unknown> | undefined;
    const template = page && page.template ? String(page.template).trim() : pageId;

    if (template === 'articles') {
      const cache = tryLoadArticlesFeedCache(pageId, config, collectArticleSourceUrlSet(page));
      externalData.articles![pageId] = {
        items: cache && Array.isArray(cache.items) ? cache.items : [],
        meta: cache ? cache.meta : null,
      };
    }

    if (template === 'bookmarks') {
      externalData.pageMeta![pageId] = getPageConfigUpdatedAtMeta(pageId);
    }

    if (template === 'content' && page) {
      externalData.content![pageId] = readContentPage(pageId, page, config);
    }

    if (template === 'projects') {
      const heatmapCache = tryLoadProjectsHeatmapCache(pageId, config);
      const repoCache: ProjectRepoCache = tryLoadProjectsRepoCache(pageId, config);
      const repoUrls = collectProjectRepoUrlSet(page);
      const repoSources = repoCache ? repoCache.meta.sources : [];
      externalData.projects![pageId] = {
        heatmap: heatmapCache
          ? {
              html: heatmapCache.html,
              meta: heatmapCache.meta as Record<string, unknown>,
              sources: heatmapCache.meta.sources,
            }
          : null,
        repoMetaMap: repoCache ? repoCache.map : null,
        repoSources,
        repoStaleSources: collectStaleSources(repoSources, repoUrls),
        repoFailedSources: collectFailedSources(repoSources, repoUrls),
        hasRepoSource: repoUrls.size > 0,
      };
    }
  });

  return externalData;
}

export { buildArticlesCategoriesByPageCategories, buildProjectsMeta, collectSiteExternalData };
