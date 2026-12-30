const { SELECTORS, qs } = require('../../dom/selectors.ts') as typeof import('../../dom/selectors');

type TextHighlightRange = {
  start: number;
  end: number;
};

function findTextHighlightRanges(text: string, searchTerm: string): TextHighlightRange[] {
  if (!text || !searchTerm) return [];
  const lowerText = text.toLowerCase();
  const lowerTerm = searchTerm.toLowerCase();
  if (!lowerTerm) return [];

  const ranges: TextHighlightRange[] = [];
  let fromIndex = 0;
  while (fromIndex <= lowerText.length - lowerTerm.length) {
    const index = lowerText.indexOf(lowerTerm, fromIndex);
    if (index < 0) break;
    ranges.push({ start: index, end: index + lowerTerm.length - 1 });
    fromIndex = index + lowerTerm.length;
  }
  return ranges;
}

module.exports = function highlightSearchTerm(card: HTMLElement | null, searchTerm: string): void {
  if (!card || !searchTerm) return;

  try {
    // 兼容 projects repo 卡片：title/desc 不一定是 h3/p
    const titleElement = qs(SELECTORS.siteTitle, card) || qs(SELECTORS.repoTitle, card);
    const descriptionElement =
      qs(SELECTORS.siteDescription, card) || qs(SELECTORS.repoDescription, card);

    const hasPinyinMatch =
      typeof PinyinMatch !== 'undefined' && PinyinMatch && typeof PinyinMatch.match === 'function';

    const applyRangeHighlight = (element: HTMLElement, start: number, end: number): void => {
      const text = element.textContent || '';
      const safeStart = Math.max(0, Math.min(text.length, start));
      const safeEnd = Math.max(safeStart, Math.min(text.length - 1, end));

      const fragment = document.createDocumentFragment();
      fragment.appendChild(document.createTextNode(text.slice(0, safeStart)));

      const span = document.createElement('span');
      span.className = 'highlight';
      span.textContent = text.slice(safeStart, safeEnd + 1);
      fragment.appendChild(span);

      fragment.appendChild(document.createTextNode(text.slice(safeEnd + 1)));

      while (element.firstChild) {
        element.removeChild(element.firstChild);
      }
      element.appendChild(fragment);
    };

    const highlightInElement = (element: HTMLElement | null): void => {
      if (!element) return;

      const rawText = element.textContent || '';
      if (!rawText) return;

      const ranges = findTextHighlightRanges(rawText, searchTerm);
      if (ranges.length > 0) {
        const fragment = document.createDocumentFragment();
        let lastIndex = 0;

        ranges.forEach(({ start, end }) => {
          if (start > lastIndex) {
            fragment.appendChild(document.createTextNode(rawText.slice(lastIndex, start)));
          }
          const span = document.createElement('span');
          span.className = 'highlight';
          span.textContent = rawText.slice(start, end + 1);
          fragment.appendChild(span);
          lastIndex = end + 1;
        });

        if (lastIndex < rawText.length) {
          fragment.appendChild(document.createTextNode(rawText.slice(lastIndex)));
        }

        while (element.firstChild) {
          element.removeChild(element.firstChild);
        }
        element.appendChild(fragment);
        return;
      }

      if (hasPinyinMatch) {
        const arr = PinyinMatch.match(rawText, searchTerm);
        if (Array.isArray(arr) && arr.length >= 2) {
          const [start, end] = arr;
          applyRangeHighlight(element, Number(start), Number(end));
        }
      }
    };

    highlightInElement(titleElement);
    highlightInElement(descriptionElement);
  } catch (error) {
    console.error('Error highlighting search term');
  }
};

module.exports.findTextHighlightRanges = findTextHighlightRanges;
