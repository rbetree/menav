// 解析 Worker：大文件在独立线程解析，取消时由主线程 terminate，不阻塞页面也不访问网络。
import { parseBookmarks } from '../lib/bookmarks/parser-core.ts';
import type { ParserLogger } from '../lib/bookmarks/parser-core.ts';
import { normalizeBookmarkCategories } from '../lib/bookmarks/import-rules.ts';

const silentLogger: ParserLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

type ParseRequest = { id: number; html: string };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<ParseRequest>) => void) | null;
  postMessage: (message: unknown) => void;
};

workerScope.onmessage = (event) => {
  const { id, html } = event.data;
  try {
    const parsed = parseBookmarks(html, silentLogger);
    const normalized = normalizeBookmarkCategories(parsed.categories);
    workerScope.postMessage({
      id,
      ok: true,
      normalized,
      truncated: typeof parsed.truncated === 'number' ? parsed.truncated : 0,
    });
  } catch (error) {
    workerScope.postMessage({
      id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
