import { createHash } from 'node:crypto';

import type { CardViewModel } from '../../types/card';
import type { SiteModel } from '../../types/model';
import type { SearchIndexItem, SearchIndexPayload } from '../../types/search';
import { SEARCH_INDEX_FILE_NAME } from '../../shared/search-index.ts';

const SEARCH_INDEX_SCHEMA_VERSION = 1;
const MENAV_SEARCH_INDEX_FILE = SEARCH_INDEX_FILE_NAME;
const SEARCH_INDEX_CONTENT_HASH_LENGTH = 10;

// 与运行时 normalizeIndexItem 实际读取的字段一致；新增消费字段时必须同步，否则内容变化不会刷新缓存版本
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
] as const satisfies ReadonlyArray<keyof SearchIndexItem>;

type SearchIndexContent = Pick<SearchIndexPayload, 'schemaVersion' | 'items'>;

function createSearchIndexItem(card: CardViewModel): SearchIndexItem {
  return {
    pageId: card.pageId,
    title: card.title,
    description: card.description,
    url: card.safeUrl,
    icon: card.icon,
    type: card.type,
    ...(card.style ? { style: card.style } : {}),
    ...(card.faviconUrl ? { faviconUrl: card.faviconUrl } : {}),
    ...(card.forceIconMode ? { forceIconMode: card.forceIconMode } : {}),
    ...(card.categoryId ? { categoryId: card.categoryId } : {}),
    ...(card.categoryName ? { categoryName: card.categoryName } : {}),
    ...(card.categoryPath && card.categoryPath.length > 0
      ? { categoryPath: card.categoryPath }
      : {}),
    ...(card.publishedAt ? { publishedAt: card.publishedAt } : {}),
    ...(card.source ? { source: card.source } : {}),
    ...(card.language ? { language: card.language } : {}),
    ...(card.languageColor ? { languageColor: card.languageColor } : {}),
    ...(card.stars !== undefined ? { stars: card.stars } : {}),
    ...(card.forks !== undefined ? { forks: card.forks } : {}),
    ...(card.issues !== undefined ? { issues: card.issues } : {}),
    ...(card.external !== undefined ? { external: card.external } : {}),
    searchText: card.searchText,
  };
}

function buildSearchIndex(model: SiteModel): SearchIndexPayload {
  const sources = model.searchSources;
  const items = sources.map((source) => createSearchIndexItem(source));

  return {
    schemaVersion: SEARCH_INDEX_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    items,
  };
}

// 只序列化 schema 与运行时消费字段，字段顺序固定、保留数组顺序，并排除构建时间等易变字段
function serializeSearchIndexContent(content: SearchIndexContent): string {
  return JSON.stringify({
    schemaVersion: content.schemaVersion,
    items: content.items.map((item) => {
      const ordered: Record<string, unknown> = {};
      SEARCH_INDEX_CONTENT_FIELDS.forEach((field) => {
        const value = item[field];
        if (value !== undefined) ordered[field] = value;
      });
      return ordered;
    }),
  });
}

function computeSearchIndexContentVersion(content: SearchIndexContent): string {
  return createHash('sha256')
    .update(serializeSearchIndexContent(content))
    .digest('hex')
    .slice(0, SEARCH_INDEX_CONTENT_HASH_LENGTH);
}

export {
  MENAV_SEARCH_INDEX_FILE,
  SEARCH_INDEX_SCHEMA_VERSION,
  buildSearchIndex,
  computeSearchIndexContentVersion,
  serializeSearchIndexContent,
};
export type { SearchIndexContent, SearchIndexItem, SearchIndexPayload };
