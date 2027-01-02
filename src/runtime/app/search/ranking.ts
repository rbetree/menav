import type { RuntimeSearchIndexItem } from '../../types';

type PinyinMatcher = {
  match?: (input: string, pattern: string) => unknown;
};

type RankableSearchItem = Pick<RuntimeSearchIndexItem, 'title' | 'description' | 'searchText'>;

type SearchRankingOptions = {
  limit?: number;
  pinyinMatcher?: PinyinMatcher | null;
};

type SearchRankingResult<T> = {
  totalMatches: number;
  matchedItems: T[];
};

// 卡片逐条创建，结果过多会拖慢渲染；超出部分不进入结果页
const SEARCH_RESULT_LIMIT = 200;

const RANK_EXACT_TITLE = 0;
const RANK_TITLE_PREFIX = 1;
const RANK_TITLE_INCLUDES = 2;
const RANK_SEARCH_TEXT_INCLUDES = 3;
const RANK_TITLE_PINYIN = 4;
const RANK_SEARCH_TEXT_PINYIN = 5;

function normalizeSearchTerm(value: unknown): string {
  return String(value === null || value === undefined ? '' : value)
    .trim()
    .toLowerCase();
}

function resolvePinyinMatcher(matcher?: PinyinMatcher | null): PinyinMatcher | null {
  if (matcher !== undefined) {
    return matcher && typeof matcher.match === 'function' ? matcher : null;
  }
  const globalMatcher = (globalThis as { PinyinMatch?: PinyinMatcher }).PinyinMatch;
  return globalMatcher && typeof globalMatcher.match === 'function' ? globalMatcher : null;
}

function matchesPinyin(matcher: PinyinMatcher | null, text: string, term: string): boolean {
  if (!matcher || !text || !term) return false;
  try {
    return Boolean(matcher.match?.(text, term));
  } catch {
    return false;
  }
}

// 返回 null 表示不匹配；数字越小越靠前，同分由调用方按原始顺序稳定排序
function rankSearchItem(
  item: RankableSearchItem,
  normalizedTerm: string,
  pinyinMatcher?: PinyinMatcher | null
): number | null {
  if (!normalizedTerm) return null;

  const title = normalizeSearchTerm(item.title);
  const searchText = normalizeSearchTerm(
    item.searchText || `${item.title || ''} ${item.description || ''}`
  );

  if (title === normalizedTerm) return RANK_EXACT_TITLE;
  if (title.startsWith(normalizedTerm)) return RANK_TITLE_PREFIX;
  if (title.includes(normalizedTerm)) return RANK_TITLE_INCLUDES;
  if (searchText.includes(normalizedTerm)) return RANK_SEARCH_TEXT_INCLUDES;

  // 直接文字命中后不再做拼音判断，避免对大量条目执行昂贵匹配
  const matcher = resolvePinyinMatcher(pinyinMatcher);
  if (matchesPinyin(matcher, title, normalizedTerm)) return RANK_TITLE_PINYIN;
  if (matchesPinyin(matcher, searchText, normalizedTerm)) return RANK_SEARCH_TEXT_PINYIN;
  return null;
}

function searchIndexItems<T extends RankableSearchItem>(
  items: T[],
  searchTerm: string,
  options: SearchRankingOptions = {}
): SearchRankingResult<T> {
  const normalizedTerm = normalizeSearchTerm(searchTerm);
  if (!normalizedTerm || !Array.isArray(items) || items.length === 0) {
    return { totalMatches: 0, matchedItems: [] };
  }

  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.max(0, Math.floor(options.limit))
      : SEARCH_RESULT_LIMIT;
  const matcher = resolvePinyinMatcher(options.pinyinMatcher);
  const ranked: Array<{ item: T; rank: number; index: number }> = [];

  items.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const rank = rankSearchItem(item, normalizedTerm, matcher);
    if (rank !== null) ranked.push({ item, rank, index });
  });

  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);

  return {
    totalMatches: ranked.length,
    matchedItems: ranked.slice(0, limit).map((entry) => entry.item),
  };
}

module.exports = {
  SEARCH_RESULT_LIMIT,
  normalizeSearchTerm,
  rankSearchItem,
  searchIndexItems,
};
