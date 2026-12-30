import type { CategoryItem } from '../../types/page';

const PINNED_CATEGORY_NAME = '置顶';
const CHILD_KEYS = ['subcategories', 'groups', 'subgroups'] as const;

function categoryHasCards(category: CategoryItem | null | undefined): boolean {
  if (!category || typeof category !== 'object') return false;
  if (Array.isArray(category.cards) && category.cards.length > 0) return true;
  return CHILD_KEYS.some((key) => (category[key] ?? []).some((child) => categoryHasCards(child)));
}

function pageHasCards(categories: CategoryItem[]): boolean {
  return categories.some((category) => categoryHasCards(category));
}

// 手机首屏优先展示置顶分类；没有置顶时把首个可用分类排到最前。
function orderHomeCategories(categories: CategoryItem[]): CategoryItem[] {
  const pinnedIndex = categories.findIndex(
    (category) => String(category?.name ?? '').trim() === PINNED_CATEGORY_NAME
  );
  if (pinnedIndex >= 0) {
    if (pinnedIndex === 0) return categories;
    return [categories[pinnedIndex], ...categories.filter((_, index) => index !== pinnedIndex)];
  }
  const firstAvailableIndex = categories.findIndex((category) => categoryHasCards(category));
  if (firstAvailableIndex <= 0) return categories;
  return [
    categories[firstAvailableIndex],
    ...categories.filter((_, index) => index !== firstAvailableIndex),
  ];
}

export { categoryHasCards, orderHomeCategories, pageHasCards };
