const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SEARCH_INDEX_SCHEMA_VERSION,
  loadBuildSearchIndex,
} = require('../src/runtime/app/search/search-index-loader.ts');

function createState() {
  return { searchIndex: { status: 'idle', items: [] } };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function createPayload(items) {
  return {
    schemaVersion: SEARCH_INDEX_SCHEMA_VERSION,
    generatedAt: '2026-01-01T00:00:00.000Z',
    items,
  };
}

async function withMockFetch(mockFetch, fn) {
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const logged = [];
  globalThis.fetch = mockFetch;
  console.error = (...args) => {
    logged.push(args);
  };
  try {
    return await fn(logged);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  }
}

test('搜索索引加载器：成功时进入就绪状态并过滤无效条目', async () => {
  const state = createState();
  const payload = createPayload([
    { pageId: 'common', title: '知乎', description: '问答', url: 'https://example.com/zhihu' },
    { pageId: 'common', title: '', description: '缺少标题应被丢弃' },
    null,
  ]);

  await withMockFetch(
    async () => jsonResponse(payload),
    async (logged) => {
      const request = loadBuildSearchIndex(state);
      assert.equal(state.searchIndex.status, 'loading', '发起请求后应处于加载中');
      await request;
      assert.equal(state.searchIndex.status, 'ready');
      assert.equal(state.searchIndex.error, undefined);
      assert.equal(state.searchIndex.source, 'build');
      assert.equal(state.searchIndex.items.length, 1);
      assert.equal(state.searchIndex.items[0].title, '知乎');
      assert.equal(logged.length, 0);
    }
  );
});

test('搜索索引加载器：HTTP 503 进入失败状态且不自动重入，重试后恢复', async () => {
  const state = createState();
  let fetchCalls = 0;

  await withMockFetch(
    async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return jsonResponse({ message: 'unavailable' }, 503);
      return jsonResponse(createPayload([{ pageId: 'common', title: '知乎' }]));
    },
    async (logged) => {
      await loadBuildSearchIndex(state);
      assert.equal(state.searchIndex.status, 'failed');
      assert.equal(state.searchIndex.error, 'HTTP 503');
      assert.deepEqual(state.searchIndex.items, []);
      assert.equal(fetchCalls, 1);
      assert.equal(logged.length, 1, '技术细节应写入日志');

      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(fetchCalls, 1, '失败后不应自动再次请求');

      await loadBuildSearchIndex(state);
      assert.equal(fetchCalls, 2);
      assert.equal(state.searchIndex.status, 'ready');
      assert.equal(state.searchIndex.error, undefined);
      assert.equal(state.searchIndex.items[0].title, '知乎');
    }
  );
});

test('搜索索引加载器：错误结构（schemaVersion 或 items）进入失败状态', async () => {
  const cases = [
    { payload: { schemaVersion: 2, items: [] }, message: 'search index schema mismatch' },
    {
      payload: { schemaVersion: SEARCH_INDEX_SCHEMA_VERSION, items: 'not-array' },
      message: 'search index schema mismatch',
    },
    { payload: null, message: 'search index schema mismatch' },
  ];

  for (const testCase of cases) {
    const state = createState();
    let fetchCalls = 0;
    await withMockFetch(
      async () => {
        fetchCalls += 1;
        return jsonResponse(testCase.payload);
      },
      async () => {
        await loadBuildSearchIndex(state);
        assert.equal(state.searchIndex.status, 'failed');
        assert.equal(state.searchIndex.error, testCase.message);
        assert.deepEqual(state.searchIndex.items, []);
        assert.equal(fetchCalls, 1);
      }
    );
  }
});

test('搜索索引加载器：无效 JSON 响应进入失败状态', async () => {
  const state = createState();
  await withMockFetch(
    async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    }),
    async () => {
      await loadBuildSearchIndex(state);
      assert.equal(state.searchIndex.status, 'failed');
      assert.match(state.searchIndex.error, /Unexpected token/);
    }
  );
});

test('搜索索引加载器：共用进行中的请求，就绪后不再请求', async () => {
  const state = createState();
  let fetchCalls = 0;
  let resolveFetch;
  const fetchGate = new Promise((resolve) => {
    resolveFetch = resolve;
  });

  await withMockFetch(
    async () => {
      fetchCalls += 1;
      await fetchGate;
      return jsonResponse(createPayload([{ pageId: 'common', title: '知乎' }]));
    },
    async () => {
      const first = loadBuildSearchIndex(state);
      const second = loadBuildSearchIndex(state);
      assert.strictEqual(first, second, '进行中的请求应被共用');
      assert.equal(fetchCalls, 1);
      assert.equal(state.searchIndex.status, 'loading');

      resolveFetch();
      await Promise.all([first, second]);
      assert.equal(state.searchIndex.status, 'ready');
      assert.equal(fetchCalls, 1);

      await loadBuildSearchIndex(state);
      assert.equal(fetchCalls, 1, '就绪后再次调用不应重新请求');
    }
  );
});

function createFakeLocalStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
    keys() {
      return [...store.keys()];
    },
  };
}

async function withFakeWindow(fn) {
  const originalWindow = globalThis.window;
  const localStorage = createFakeLocalStorage();
  globalThis.window = { localStorage };
  try {
    return await fn(localStorage);
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
}

test('搜索索引加载器：弱网失败时回退到已有缓存，并允许重试更新', async () => {
  await withFakeWindow(async () => {
    const firstState = createState();
    await withMockFetch(
      async () => jsonResponse(createPayload([{ pageId: 'common', title: '知乎' }])),
      async () => {
        await loadBuildSearchIndex(firstState);
        assert.equal(firstState.searchIndex.status, 'ready');
      }
    );

    const cachedState = createState();
    let fetchCalls = 0;
    await withMockFetch(
      async () => {
        fetchCalls += 1;
        if (fetchCalls === 1) throw new TypeError('Failed to fetch');
        return jsonResponse(createPayload([{ pageId: 'common', title: '文档工具' }]));
      },
      async () => {
        await loadBuildSearchIndex(cachedState);
        assert.equal(cachedState.searchIndex.status, 'cached');
        assert.equal(cachedState.searchIndex.source, 'cache');
        assert.equal(cachedState.searchIndex.error, 'Failed to fetch');
        assert.equal(cachedState.searchIndex.items[0].title, '知乎');
        assert.equal(fetchCalls, 1);

        await loadBuildSearchIndex(cachedState);
        assert.equal(fetchCalls, 2);
        assert.equal(cachedState.searchIndex.status, 'ready');
        assert.equal(cachedState.searchIndex.source, 'build');
        assert.equal(cachedState.searchIndex.error, undefined);
        assert.equal(cachedState.searchIndex.items[0].title, '文档工具');
      }
    );
  });
});

test('搜索索引加载器：缓存损坏或无条目时按失败处理', async () => {
  await withFakeWindow(async (localStorage) => {
    const firstState = createState();
    await withMockFetch(
      async () => jsonResponse(createPayload([{ pageId: 'common', title: '知乎' }])),
      async () => {
        await loadBuildSearchIndex(firstState);
      }
    );
    const cacheKey = localStorage.keys()[0];
    assert.ok(cacheKey, '成功加载后应写入缓存');

    localStorage.setItem(cacheKey, '{broken json');
    const brokenState = createState();
    await withMockFetch(
      async () => {
        throw new TypeError('Failed to fetch');
      },
      async () => {
        await loadBuildSearchIndex(brokenState);
        assert.equal(brokenState.searchIndex.status, 'failed');
        assert.deepEqual(brokenState.searchIndex.items, []);
      }
    );

    localStorage.setItem(
      cacheKey,
      JSON.stringify({ schemaVersion: SEARCH_INDEX_SCHEMA_VERSION, items: [] })
    );
    const emptyState = createState();
    await withMockFetch(
      async () => {
        throw new TypeError('Failed to fetch');
      },
      async () => {
        await loadBuildSearchIndex(emptyState);
        assert.equal(emptyState.searchIndex.status, 'failed');
        assert.deepEqual(emptyState.searchIndex.items, []);
      }
    );
  });
});

async function withMockDocument(textContent, fn) {
  const originalDocument = globalThis.document;
  globalThis.document = {
    querySelector: (selector) =>
      selector.includes('menav-runtime-config') ? { textContent } : null,
  };
  try {
    return await fn();
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
}

test('搜索索引加载器：优先读取页面配置中的带版本索引地址', async () => {
  const state = createState();
  const requestedUrls = [];
  const configText = JSON.stringify({ searchIndexUrl: './search-index.json?v=abc1234567' });

  await withMockDocument(configText, () =>
    withMockFetch(
      async (url) => {
        requestedUrls.push(url);
        return jsonResponse(createPayload([{ pageId: 'common', title: '知乎' }]));
      },
      async () => {
        await loadBuildSearchIndex(state);
        assert.equal(state.searchIndex.status, 'ready');
        assert.deepEqual(requestedUrls, ['./search-index.json?v=abc1234567']);
      }
    )
  );
});

test('搜索索引加载器：页面配置缺失或地址无效时回退默认相对路径', async () => {
  const cases = [
    { name: '配置缺省', textContent: JSON.stringify({ version: '1.0.0' }) },
    { name: '空地址', textContent: JSON.stringify({ searchIndexUrl: '   ' }) },
    { name: '非字符串', textContent: JSON.stringify({ searchIndexUrl: 123 }) },
  ];

  for (const testCase of cases) {
    const state = createState();
    const requestedUrls = [];
    await withMockDocument(testCase.textContent, () =>
      withMockFetch(
        async (url) => {
          requestedUrls.push(url);
          return jsonResponse(createPayload([{ pageId: 'common', title: '知乎' }]));
        },
        async () => {
          await loadBuildSearchIndex(state);
          assert.equal(state.searchIndex.status, 'ready', testCase.name);
          assert.deepEqual(requestedUrls, ['./search-index.json'], testCase.name);
        }
      )
    );
  }
});
