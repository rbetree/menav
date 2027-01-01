const SELECTORS = {
  metaVersion: 'meta[name="menav-version"]',
  themeColorMeta: 'menav-theme-color',
  runtimeConfigData: 'script#menav-runtime-config[type="application/json"]',
  searchInput: 'search',
  searchBox: '.search-box',
  searchResultsPage: 'search-results',
  searchSection: '.search-section',
  searchRetryButton: '.search-retry-btn',
  searchEngineToggle: '.search-engine-toggle',
  searchEngineIcon: '.search-engine-icon',
  searchEngineLabel: '.search-engine-label',
  searchEngineDropdown: '.search-engine-dropdown',
  searchEngineOption: '.search-engine-option',
  menuToggle: '.menu-toggle',
  searchToggle: '.search-toggle',
  sidebar: '.sidebar',
  searchContainer: '.search-container',
  overlay: '.overlay',
  sidebarToggle: '.sidebar-toggle',
  content: '.content',
  themeToggle: '.theme-toggle',
  page: '.page',
  pageWithId: '.page[id]',
  pageActive: '.page.active',
  pageTemplate: 'template[data-page-template]',
  category: '.category',
  categoryHeading: '.category h2',
  navItem: '.nav-item',
  navItemWithPage: '.nav-item[data-page]',
  navItemActive: '.nav-item.active',
  navItemWrapper: '.nav-item-wrapper',
  bottomNav: '.bottom-nav',
  bottomNavItem: '.bottom-nav-item',
  bottomNavItemActive: '.bottom-nav-item.active',
  bottomNavIndicator: '.bottom-nav-indicator',
  submenu: '.submenu',
  submenuItem: '.submenu-item',
  submenuPanel: '.sidebar-submenu-panel',
  categoryToggle: 'category-toggle',
  nestedToggleHeader: '[data-toggle="category"], [data-toggle="group"]',
  nestedToggleButton: '.category-toggle-btn, .group-toggle-btn',
  nestedCategoryContent: ':scope > .category-content',
  nestedGroupContent: ':scope > .group-content',
  nestedCollapsibleHeader:
    '.category > .category-header[data-toggle="category"], .group > .group-header[data-toggle="group"]',
  nestedCategoryHeader: ':scope > .category-header[data-toggle="category"]',
  nestedGroupHeader: ':scope > .group-header[data-toggle="group"]',
  nestedHeader:
    ':scope > .category-header, :scope > .subcategory-header, :scope > .group-header, :scope > .subgroup-header',
  sitesContainer: '[data-container="sites"]',
  siteCard: '.site-card',
  siteTitle: 'h3',
  repoTitle: '.repo-title',
  siteDescription: 'p',
  repoDescription: '.repo-desc',
  dataTooltip: '[data-tooltip]',
} as const;

function qs<T extends HTMLElement = HTMLElement>(
  selector: string,
  root: ParentNode = document
): T | null {
  return root.querySelector(selector) as T | null;
}

function qsa<T extends HTMLElement = HTMLElement>(
  selector: string,
  root: ParentNode = document
): T[] {
  return Array.from(root.querySelectorAll(selector)) as T[];
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function dataTypeSelector(type: string): string {
  return `[data-type="${type}"]`;
}

function dataTypeAttrSelector(type: string, attr: string, value: string): string {
  return `[data-type="${type}"][${attr}="${value}"]`;
}
export { SELECTORS, qs, qsa, byId, dataTypeSelector, dataTypeAttrSelector };
