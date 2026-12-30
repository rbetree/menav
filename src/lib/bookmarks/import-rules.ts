// 书签导入规则（零 Node API）：CLI、后台 Worker 与本地可视化预览共用同一套有效性、目录与重复判断。
import { sanitizeUrl } from '../../shared/sanitize-url.ts';
import type { BookmarkCategory, BookmarkSite } from './parser-core.ts';

type BookmarkInvalidReason = 'empty-name' | 'empty-url' | 'unsafe-url';

type InvalidBookmark = {
  folderPath: string[];
  name: string;
  url: string;
  reason: BookmarkInvalidReason;
};

type NormalizedBookmarks = {
  categories: BookmarkCategory[];
  valid: number;
  skipped: number;
  invalid: InvalidBookmark[];
};

type ImportFolder = {
  id: string;
  parentId: string | null;
  path: string[];
  name: string;
  icon: string;
  depth: number;
  siteIds: string[];
  childIds: string[];
};

type ImportSite = {
  id: string;
  folderId: string;
  folderPath: string[];
  name: string;
  url: string;
  icon: string;
  description: string;
};

type DuplicateGroup = {
  url: string;
  siteIds: string[];
  folderPaths: string[][];
  crossFolder: boolean;
};

type ImportLimitIssue = {
  code: 'input-too-large' | 'too-many-links';
  message: string;
};

// 与后台管理台导入保持同一上限；链接数上限用于限制浏览器端渲染与差异计算规模。
const MAX_BOOKMARK_INPUT_BYTES = 8_000_000;
const MAX_BOOKMARK_LINKS = 10_000;

const CHILD_KEYS = ['subcategories', 'groups', 'subgroups'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isValidBookmarkUrl(url: string): boolean {
  const safe = sanitizeUrl(url, { allowedSchemes: ['http', 'https'] });
  if (safe === null) return false;
  try {
    const parsed = new URL(safe);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeBookmarkCategories(categories: unknown): NormalizedBookmarks {
  let valid = 0;
  let skipped = 0;
  const invalid: InvalidBookmark[] = [];

  const walk = (nodes: unknown[], parentPath: string[]): BookmarkCategory[] => {
    const result: BookmarkCategory[] = [];
    for (const rawNode of nodes) {
      if (!isRecord(rawNode)) continue;
      const node = rawNode as BookmarkCategory & Record<string, unknown>;
      const nodeName = typeof node.name === 'string' ? node.name : '';
      const folderPath = Array.isArray(node.path)
        ? node.path.map((part) => String(part))
        : [...parentPath, nodeName].filter(Boolean);
      const next: BookmarkCategory = { ...node };

      if (Array.isArray(node.sites)) {
        const sites: BookmarkSite[] = [];
        for (const rawSite of node.sites) {
          const siteName = typeof rawSite?.name === 'string' ? rawSite.name.trim() : '';
          const url = typeof rawSite?.url === 'string' ? rawSite.url.trim() : '';
          if (!siteName) {
            skipped += 1;
            invalid.push({ folderPath, name: siteName, url, reason: 'empty-name' });
            continue;
          }
          if (!url) {
            skipped += 1;
            invalid.push({ folderPath, name: siteName, url, reason: 'empty-url' });
            continue;
          }
          if (!isValidBookmarkUrl(url)) {
            skipped += 1;
            invalid.push({ folderPath, name: siteName, url, reason: 'unsafe-url' });
            continue;
          }
          sites.push({ ...rawSite, name: siteName, url });
          valid += 1;
        }
        if (sites.length > 0) next.sites = sites;
        else delete next.sites;
      }

      for (const key of CHILD_KEYS) {
        const children = node[key];
        if (Array.isArray(children)) {
          const filtered = walk(children, folderPath);
          if (filtered.length > 0) next[key] = filtered;
          else delete next[key];
        }
      }

      const hasContent = Boolean(
        (next.sites && next.sites.length > 0) ||
        (next.subcategories && next.subcategories.length > 0) ||
        (next.groups && next.groups.length > 0) ||
        (next.subgroups && next.subgroups.length > 0)
      );
      if (hasContent) result.push(next);
    }
    return result;
  };

  const normalized = walk(Array.isArray(categories) ? categories : [], []);
  return { categories: normalized, valid, skipped, invalid };
}

function flattenImportCategories(categories: BookmarkCategory[]): {
  folders: ImportFolder[];
  sites: ImportSite[];
} {
  const folders: ImportFolder[] = [];
  const sites: ImportSite[] = [];
  let folderSeq = 0;
  let siteSeq = 0;

  const visit = (
    nodes: BookmarkCategory[],
    parentId: string | null,
    parentPath: string[],
    depth: number
  ): string[] => {
    const ids: string[] = [];
    for (const node of nodes) {
      const name = typeof node.name === 'string' ? node.name : '';
      const path =
        Array.isArray(node.path) && node.path.length > 0
          ? node.path.map((part) => String(part))
          : [...parentPath, name].filter(Boolean);
      const folder: ImportFolder = {
        id: `f${folderSeq++}`,
        parentId,
        path,
        name,
        icon: typeof node.icon === 'string' ? node.icon : '',
        depth,
        siteIds: [],
        childIds: [],
      };
      folders.push(folder);
      ids.push(folder.id);

      for (const site of node.sites ?? []) {
        const siteId = `s${siteSeq++}`;
        sites.push({
          id: siteId,
          folderId: folder.id,
          folderPath: path,
          name: site.name,
          url: site.url,
          icon: site.icon,
          description: site.description,
        });
        folder.siteIds.push(siteId);
      }

      for (const key of CHILD_KEYS) {
        const children = node[key];
        if (Array.isArray(children) && children.length > 0) {
          folder.childIds.push(...visit(children, folder.id, path, depth + 1));
        }
      }
    }
    return ids;
  };

  visit(categories, null, [], 1);
  return { folders, sites };
}

function findDuplicateGroups(sites: ImportSite[]): DuplicateGroup[] {
  const byUrl = new Map<string, ImportSite[]>();
  for (const site of sites) {
    const list = byUrl.get(site.url);
    if (list) list.push(site);
    else byUrl.set(site.url, [site]);
  }

  const groups: DuplicateGroup[] = [];
  for (const [url, list] of byUrl) {
    if (list.length < 2) continue;
    const folderPaths = list.map((site) => site.folderPath);
    const uniqueFolders = new Set(folderPaths.map((path) => path.join('\u0000')));
    groups.push({
      url,
      siteIds: list.map((site) => site.id),
      folderPaths,
      crossFolder: uniqueFolders.size > 1,
    });
  }
  return groups;
}

function checkImportLimits(input: { bytes: number; valid: number }): {
  ok: boolean;
  issues: ImportLimitIssue[];
} {
  const issues: ImportLimitIssue[] = [];
  if (input.bytes > MAX_BOOKMARK_INPUT_BYTES) {
    issues.push({
      code: 'input-too-large',
      message: `书签文件超过 ${Math.round(MAX_BOOKMARK_INPUT_BYTES / 1_000_000)} MB 上限，请拆分后重新导出`,
    });
  }
  if (input.valid > MAX_BOOKMARK_LINKS) {
    issues.push({
      code: 'too-many-links',
      message: `有效书签超过 ${MAX_BOOKMARK_LINKS} 条上限，请拆分后重新导出`,
    });
  }
  return { ok: issues.length === 0, issues };
}

export {
  CHILD_KEYS,
  MAX_BOOKMARK_INPUT_BYTES,
  MAX_BOOKMARK_LINKS,
  checkImportLimits,
  findDuplicateGroups,
  flattenImportCategories,
  isValidBookmarkUrl,
  normalizeBookmarkCategories,
};
export type {
  BookmarkInvalidReason,
  DuplicateGroup,
  ImportFolder,
  ImportLimitIssue,
  ImportSite,
  InvalidBookmark,
  NormalizedBookmarks,
};
