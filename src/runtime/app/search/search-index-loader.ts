import type { RuntimeSearchIndexItem, RuntimeState } from '../../types';
import type { SearchIndexPayload } from '../../../types/search';
import { DEFAULT_SEARCH_INDEX_URL } from '../../../shared/search-index.ts';

const { normalizeIndexItem } = require('./index-item.ts') as {
  normalizeIndexItem: (raw: unknown) => RuntimeSearchIndexItem | null;
};
const { getRuntimeConfig } =
  require('../../runtime-config.ts') as typeof import('../../runtime-config');

const SEARCH_INDEX_SCHEMA_VERSION = 1;
const SEARCH_INDEX_URL = DEFAULT_SEARCH_INDEX_URL;

// 同一状态共用进行中的请求，避免重复聚焦或连续输入触发多次下载
const inFlightLoads = new WeakMap<RuntimeState, Promise<void>>();

// 页面配置可注入带版本查询串的地址；配置缺失或无效时回退到默认相对路径
function resolveSearchIndexUrl(): string {
  try {
    const config = getRuntimeConfig();
    const configured =
      config && typeof config.searchIndexUrl === 'string' ? config.searchIndexUrl.trim() : '';
    return configured || SEARCH_INDEX_URL;
  } catch {
    return SEARCH_INDEX_URL;
  }
}

// 版本化后的索引 URL 作为缓存键，内容变化时自动换键
function searchIndexCacheKey(url: string): string {
  return 'menav_search_index_cache_v1:' + url;
}

function readCachedSearchIndex(url: string): RuntimeSearchIndexItem[] | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(searchIndexCacheKey(url));
    if (!raw) return null;
    const payload = JSON.parse(raw) as { schemaVersion?: unknown; items?: unknown };
    if (
      !payload ||
      payload.schemaVersion !== SEARCH_INDEX_SCHEMA_VERSION ||
      !Array.isArray(payload.items)
    ) {
      return null;
    }
    const items = payload.items
      .map((item) => normalizeIndexItem(item))
      .filter((item: RuntimeSearchIndexItem | null): item is RuntimeSearchIndexItem =>
        Boolean(item)
      );
    return items.length > 0 ? items : null;
  } catch (error) {
    return null;
  }
}

function writeCachedSearchIndex(url: string, items: RuntimeSearchIndexItem[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      searchIndexCacheKey(url),
      JSON.stringify({ schemaVersion: SEARCH_INDEX_SCHEMA_VERSION, items })
    );
  } catch (error) {
    // 隐私模式或配额不足时忽略缓存写入，不影响当前搜索
  }
}

function loadBuildSearchIndex(state: RuntimeState): Promise<void> {
  if (!state.searchIndex) {
    state.searchIndex = { status: 'idle', items: [] };
  }
  if (state.searchIndex.status === 'ready') return Promise.resolve();

  const existing = inFlightLoads.get(state);
  if (existing) return existing;

  state.searchIndex.status = 'loading';
  state.searchIndex.error = undefined;

  let resolveRequest: () => void = () => {};
  const request = new Promise<void>((resolve) => {
    resolveRequest = resolve;
  });
  inFlightLoads.set(state, request);

  const url = resolveSearchIndexUrl();

  void (async () => {
    try {
      const response = await fetch(url, { cache: 'default' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const payload = (await response.json()) as SearchIndexPayload;
      if (
        !payload ||
        payload.schemaVersion !== SEARCH_INDEX_SCHEMA_VERSION ||
        !Array.isArray(payload.items)
      ) {
        throw new Error('search index schema mismatch');
      }

      const items = payload.items
        .map((item) => normalizeIndexItem(item))
        .filter((item: RuntimeSearchIndexItem | null): item is RuntimeSearchIndexItem =>
          Boolean(item)
        );

      state.searchIndex.items = items;
      state.searchIndex.error = undefined;
      state.searchIndex.status = 'ready';
      state.searchIndex.source = 'build';
      writeCachedSearchIndex(url, items);
    } catch (error) {
      console.error('Error loading search index:', error);
      const message = error instanceof Error ? error.message : String(error);
      const cachedItems = readCachedSearchIndex(url);
      if (cachedItems) {
        state.searchIndex.items = cachedItems;
        state.searchIndex.status = 'cached';
        state.searchIndex.source = 'cache';
        state.searchIndex.error = message;
        return;
      }
      state.searchIndex.items = [];
      state.searchIndex.status = 'failed';
      state.searchIndex.error = message;
    } finally {
      inFlightLoads.delete(state);
      resolveRequest();
    }
  })();

  return request;
}

module.exports = {
  SEARCH_INDEX_SCHEMA_VERSION,
  SEARCH_INDEX_URL,
  loadBuildSearchIndex,
  resolveSearchIndexUrl,
};
