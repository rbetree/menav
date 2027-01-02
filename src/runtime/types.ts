import type { PageRegistryItem } from '../types/page';
import type { SearchIndexItem } from '../types/search';

export type RuntimeElement = HTMLElement & {
  dataset: DOMStringMap;
  parentElement: HTMLElement | null;
};

export type RuntimeElementList<T extends Element = HTMLElement> = T[];

export type RuntimeSearchIndexItem = SearchIndexItem;

export type RuntimeSearchIndexStatus = 'idle' | 'loading' | 'ready' | 'failed' | 'cached';

export type RuntimeState = {
  homePageId: string;
  currentPageId: string;
  isInitialLoad: boolean;
  isSidebarOpen: boolean;
  isLightTheme: boolean;
  isSidebarCollapsed: boolean;
  pages: RuntimeElementList<HTMLElement> | null;
  currentSearchEngine: string;
  isSearchActive: boolean;
  searchIndex: {
    status: RuntimeSearchIndexStatus;
    source?: 'build' | 'cache';
    error?: string;
    items: RuntimeSearchIndexItem[];
  };
};

export type RuntimeDom = {
  searchInput: HTMLInputElement | null;
  searchBox: HTMLElement | null;
  searchResultsPage: HTMLElement | null;
  searchSections: RuntimeElementList<HTMLElement>;
  searchEngineToggle: HTMLElement | null;
  searchEngineToggleIcon: HTMLElement | null;
  searchEngineToggleLabel: HTMLElement | null;
  searchEngineDropdown: HTMLElement | null;
  searchEngineOptions: RuntimeElementList<HTMLElement>;
  menuToggle: HTMLElement | null;
  searchToggle: HTMLElement | null;
  sidebar: HTMLElement | null;
  searchContainer: HTMLElement | null;
  overlay: HTMLElement | null;
  sidebarToggle: HTMLElement | null;
  content: HTMLElement | null;
  themeToggle: HTMLElement | null;
  themeIcon: HTMLElement | null;
};

export type RuntimeRouterApi = {
  ui: RuntimeUiApi;
  search: RuntimeSearchApi;
};

export type RuntimeRoutingApi = {
  showPage: (pageId: string, skipSearchReset?: boolean) => void;
};

export type RuntimeSearchEngine = {
  name: string;
  shortName?: string;
  icon?: string;
  iconSvg?: string;
  url?: string | null;
};

export type RuntimeSearchEngines = Record<string, RuntimeSearchEngine>;

export type MenavIconConfig = {
  mode?: unknown;
  region?: unknown;
};

export type MenavConfigData = Record<string, unknown> & {
  homePageId?: unknown;
  navigation?: Array<{ id?: unknown }>;
  pageRegistry?: PageRegistryItem[];
  pageTemplates?: Record<string, unknown>;
  site?: {
    security?: {
      allowedSchemes?: unknown;
    };
    icons?: MenavIconConfig;
  };
  icons?: MenavIconConfig;
};

export type MenavConfig = {
  data?: MenavConfigData;
  icons?: MenavIconConfig;
  version?: unknown;
  searchIndexUrl?: unknown;
};

export type RuntimeUiApi = {
  isMobile: () => boolean;
  isSidebarCollapsed: () => boolean;
  closeAllPanels: () => void;
  initTheme: () => void;
  initSidebarState: () => void;
};

export type RuntimeSearchApi = {
  initSearchIndex: () => void;
  initSearchEngine: () => void;
  resetSearch: () => void;
  performSearch: (searchTerm: string) => void;
};

declare global {
  interface Window {
    PinyinMatch?: {
      match?: (input: string, pattern: string) => unknown;
    };
  }

  const PinyinMatch: {
    match: (input: string, pattern: string) => unknown;
  };
}
