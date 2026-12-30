import type { RuntimeSearchIndexItem, RuntimeState } from '../../types';
import type { SearchIndexPayload } from '../../../types/search';

const { normalizeIndexItem } = require('./index-item.ts') as {
  normalizeIndexItem: (raw: unknown) => RuntimeSearchIndexItem | null;
};

const SEARCH_INDEX_SCHEMA_VERSION = 1;
const SEARCH_INDEX_URL = './search-index.json';
// 版本化后的索引 URL 作为缓存键，内容变化时自动换键
const SEARCH_INDEX_CACHE_KEY = 'menav_search_index_cache_v1:' + SEARCH_INDEX_URL;

// 同一状态共用进行中的请求，避免重复聚焦或连续输入触发多次下载
const inFlightLoads = new WeakMap<RuntimeState, Promise<void>>();

function readCachedSearchIndex(): RuntimeSearchIndexItem[] | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(SEARCH_INDEX_CACHE_KEY);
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

function writeCachedSearchIndex(items: RuntimeSearchIndexItem[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      SEARCH_INDEX_CACHE_KEY,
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

  void (async () => {
    try {
      const response = await fetch(SEARCH_INDEX_URL, { cache: 'default' });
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
      writeCachedSearchIndex(items);
    } catch (error) {
      console.error('Error loading search index:', error);
      const message = error instanceof Error ? error.message : String(error);
      const cachedItems = readCachedSearchIndex();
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
};
