import type { RuntimeSearchIndexItem, RuntimeState } from '../../types';
import type { SearchIndexPayload } from '../../../types/search';

const { normalizeIndexItem } = require('./index-item.ts') as {
  normalizeIndexItem: (raw: unknown) => RuntimeSearchIndexItem | null;
};

const SEARCH_INDEX_SCHEMA_VERSION = 1;
const SEARCH_INDEX_URL = './search-index.json';

// 同一状态共用进行中的请求，避免重复聚焦或连续输入触发多次下载
const inFlightLoads = new WeakMap<RuntimeState, Promise<void>>();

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
};
