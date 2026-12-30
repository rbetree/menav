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
      const response = await fetch(resolveSearchIndexUrl(), { cache: 'default' });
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
    } catch (error) {
      console.error('Error loading search index:', error);
      state.searchIndex.items = [];
      state.searchIndex.status = 'failed';
      state.searchIndex.error = error instanceof Error ? error.message : String(error);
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
