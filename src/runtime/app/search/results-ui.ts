import type { RuntimeSearchIndexItem, RuntimeState } from '../../types';

const highlightSearchTerm = require('./highlight.ts') as (
  card: HTMLElement,
  searchTerm: string
) => void;
const { SELECTORS, qsa } =
  require('../../dom/selectors.ts') as typeof import('../../dom/selectors');

type SearchResultsUiOptions = {
  state: RuntimeState;
  searchTerm: string;
  matchedItems: RuntimeSearchIndexItem[];
  totalMatches: number;
  searchResults: Map<string, HTMLElement[]>;
  searchSections: HTMLElement[];
  searchResultsPageElement: HTMLElement;
  searchBoxElement: HTMLElement;
};

function formatMatchCount(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function showSearchResults(options: SearchResultsUiOptions): void {
  const {
    state,
    searchTerm,
    matchedItems,
    totalMatches,
    searchResults,
    searchSections,
    searchResultsPageElement,
    searchBoxElement,
  } = options;
  const hasResults = matchedItems.length > 0;
  // 在调度帧前取状态，避免异步加载完成后旧帧按新状态渲染
  const status = state.searchIndex.status;

  requestAnimationFrame(() => {
    try {
      searchSections.forEach((section: HTMLElement) => {
        try {
          const grid = section.querySelector('.sites-grid');
          if (grid) {
            grid.innerHTML = '';
          }
          section.style.display = 'none';
        } catch (sectionError) {
          console.error('Error clearing search section');
        }
      });

      searchResults.forEach((matches: HTMLElement[], pageId: string) => {
        const section = searchResultsPageElement.querySelector<HTMLElement>(
          `[data-section="${pageId}"]`
        );
        if (section) {
          try {
            const grid = section.querySelector('.sites-grid');
            if (grid) {
              const fragment = document.createDocumentFragment();

              matches.forEach((card: HTMLElement) => {
                highlightSearchTerm(card, searchTerm);
                fragment.appendChild(card);
              });

              grid.appendChild(fragment);
              section.style.display = 'block';
              // Map 按最佳匹配所在页插入，移到末尾使最佳结果所在分组先显示
              searchResultsPageElement.appendChild(section);
            }
          } catch (gridError) {
            console.error('Error updating search results grid');
          }
        }
      });

      // 先切到结果页，再更新 live region，避免在 display:none 期间写入而无法播报
      if (state.currentPageId !== 'search-results') {
        state.currentPageId = 'search-results';
        if (!state.pages) state.pages = qsa(SELECTORS.page);
        state.pages.forEach((page: HTMLElement) => {
          page.classList.toggle('active', page.id === 'search-results');
        });
      }

      const subtitle = searchResultsPageElement.querySelector('.subtitle');
      if (subtitle) {
        const cacheNote = status === 'cached' ? '（正在使用已缓存的搜索索引）' : '';
        if (hasResults) {
          subtitle.textContent =
            (totalMatches > matchedItems.length
              ? `共找到 ${formatMatchCount(totalMatches)} 条，先显示 ${formatMatchCount(matchedItems.length)} 条`
              : `共找到 ${formatMatchCount(totalMatches)} 条匹配项`) + cacheNote;
        } else if (status === 'loading') {
          subtitle.textContent = '搜索索引加载中，请稍后再试';
        } else if (status === 'failed') {
          subtitle.textContent = '搜索索引加载失败，请点击重试';
        } else if (status === 'cached') {
          subtitle.textContent = '未找到匹配的结果' + cacheNote;
        } else {
          subtitle.textContent = '未找到匹配的结果';
        }
      }

      const retryButton = searchResultsPageElement.querySelector<HTMLButtonElement>(
        SELECTORS.searchRetryButton
      );
      if (retryButton) {
        retryButton.hidden = status !== 'failed' && status !== 'cached';
      }

      searchBoxElement.classList.toggle('has-results', hasResults);
      searchBoxElement.classList.toggle('no-results', !hasResults);
    } catch (uiError) {
      console.error('Error updating search UI');
    }
  });
}

module.exports = {
  showSearchResults,
};
