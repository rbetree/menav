// 本地导入差异计算（零 Node API）：浏览器预览与导出、Node 测试共用同一套合并与替换规则。
import resultSchema from './result-schema.json';
import type { BookmarkCategory, BookmarkSite } from './parser-core.ts';
import type {
  DuplicateGroup,
  ImportFolder,
  ImportSite,
  InvalidBookmark,
  NormalizedBookmarks,
} from './import-rules.ts';
import { CHILD_KEYS, findDuplicateGroups, flattenImportCategories } from './import-rules.ts';

type ImportMode = 'merge' | 'replace-page';

type PlanStatus = 'add' | 'replace' | 'ignore' | 'keep' | 'remove';

type PlanReason =
  | 'added'
  | 'already-exists'
  | 'replaced'
  | 'replace-disabled'
  | 'duplicate'
  | 'unselected'
  | 'kept';

type ConflictSite = {
  folderPath: string[];
  name: string;
  url: string;
};

type PlanEntry = {
  siteId: string;
  folderId: string;
  folderPath: string[];
  name: string;
  url: string;
  status: PlanStatus;
  reason: PlanReason;
  conflict?: ConflictSite;
};

type RemovedSite = ConflictSite;

type ImportPlanSummary = {
  add: number;
  replace: number;
  ignore: number;
  keep: number;
  remove: number;
  unselected: number;
  duplicate: number;
  alreadyExists: number;
  replaceDisabled: number;
};

type ImportPlan = {
  mode: ImportMode;
  normalized: NormalizedBookmarks;
  truncated: number;
  duplicates: DuplicateGroup[];
  folders: ImportFolder[];
  sites: ImportSite[];
  entries: PlanEntry[];
  removed: RemovedSite[];
  summary: ImportPlanSummary;
  outputCategories: BookmarkCategory[];
  hasCurrent: boolean;
};

type ImportPlanOptions = {
  normalized: NormalizedBookmarks;
  truncated?: number;
  currentCategories?: unknown[] | null;
  selectedFolderIds: string[];
  duplicateChoices?: Record<string, string>;
  mode?: ImportMode;
  allowReplace?: boolean;
};

type PreviewDiagnostic = { code: string; message: string; path?: string };

type PreviewResult = {
  schemaVersion: number;
  status: 'succeeded';
  baseCommit: null;
  input: { file: string; sha256: string; bytes: number };
  counts: { valid: number; skipped: number; truncated: number };
  outputs: { bookmarksYml: string; siteYml: null };
  changedFiles: string[];
  configInitialized: boolean;
  diagnostics: PreviewDiagnostic[];
};

type AnyRecord = Record<string, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function folderKey(path: string[]): string {
  return path.join('\u0000');
}

function cloneCategories(categories: unknown[]): AnyRecord[] {
  return JSON.parse(JSON.stringify(categories)) as AnyRecord[];
}

function flattenCurrentSites(categories: unknown): RemovedSite[] {
  const result: RemovedSite[] = [];
  const walk = (nodes: unknown, parentPath: string[]): void => {
    if (!Array.isArray(nodes)) return;
    for (const raw of nodes) {
      if (!isRecord(raw)) continue;
      const name = typeof raw.name === 'string' ? raw.name : '';
      const path = [...parentPath, name].filter(Boolean);
      for (const key of ['sites', 'items'] as const) {
        const list = raw[key];
        if (!Array.isArray(list)) continue;
        for (const rawSite of list) {
          if (!isRecord(rawSite)) continue;
          const siteName = typeof rawSite.name === 'string' ? rawSite.name.trim() : '';
          const url = typeof rawSite.url === 'string' ? rawSite.url.trim() : '';
          if (!siteName || !url) continue;
          result.push({ folderPath: path, name: siteName, url });
        }
      }
      for (const key of CHILD_KEYS) walk(raw[key], path);
    }
  };
  walk(categories, []);
  return result;
}

function findChildCategory(parent: AnyRecord, name: string): AnyRecord | null {
  for (const key of CHILD_KEYS) {
    const children = parent[key];
    if (!Array.isArray(children)) continue;
    for (const child of children) {
      if (isRecord(child) && typeof child.name === 'string' && child.name.trim() === name) {
        return child;
      }
    }
  }
  return null;
}

function defaultFolderIcon(path: string[]): string {
  return path.length === 1 && path[0] === '根目录书签' ? 'fas fa-star' : 'fas fa-folder';
}

function ensureFolder(
  topLevel: AnyRecord[],
  path: string[],
  icons: Map<string, string>
): AnyRecord {
  const rootName = path[0];
  let current = topLevel.find(
    (node) => typeof node.name === 'string' && node.name.trim() === rootName
  );
  if (!current) {
    const rootPath = [rootName];
    current = {
      name: rootName,
      icon: icons.get(folderKey(rootPath)) || defaultFolderIcon(rootPath),
      path: rootPath,
      sites: [],
    };
    topLevel.push(current);
  }

  for (let index = 1; index < path.length; index += 1) {
    const name = path[index];
    const childPath = path.slice(0, index + 1);
    let child = findChildCategory(current, name);
    if (!child) {
      child = {
        name,
        icon: icons.get(folderKey(childPath)) || defaultFolderIcon(childPath),
        path: childPath,
        sites: [],
      };
      const containerKey = CHILD_KEYS[index - 1] ?? CHILD_KEYS[CHILD_KEYS.length - 1];
      if (!Array.isArray(current[containerKey])) current[containerKey] = [];
      (current[containerKey] as AnyRecord[]).push(child);
    }
    current = child;
  }
  return current;
}

function findFolder(topLevel: AnyRecord[], path: string[]): AnyRecord | null {
  if (path.length === 0) return null;
  let current: AnyRecord | null =
    topLevel.find((node) => typeof node.name === 'string' && node.name.trim() === path[0]) ?? null;
  for (let index = 1; index < path.length && current; index += 1) {
    current = findChildCategory(current, path[index]);
  }
  return current;
}

function siteListOf(category: AnyRecord): AnyRecord[] | null {
  if (Array.isArray(category.sites)) return category.sites as AnyRecord[];
  if (Array.isArray(category.items)) return category.items as AnyRecord[];
  return null;
}

function appendSite(category: AnyRecord, site: BookmarkSite): void {
  let list = siteListOf(category);
  if (!list) {
    category.sites = [];
    list = category.sites as AnyRecord[];
  }
  list.push({
    name: site.name,
    url: site.url,
    icon: site.icon,
    description: site.description,
  });
}

function replaceSite(category: AnyRecord, site: BookmarkSite): boolean {
  const list = siteListOf(category);
  if (!list) return false;
  const existing = list.find(
    (item) =>
      isRecord(item) &&
      typeof item.name === 'string' &&
      item.name.trim() === site.name &&
      typeof item.url === 'string' &&
      item.url.trim() !== site.url
  );
  if (!existing) return false;
  existing.url = site.url;
  if (site.icon) existing.icon = site.icon;
  if (site.description) existing.description = site.description;
  return true;
}

function buildIconsMap(folders: ImportFolder[]): Map<string, string> {
  const icons = new Map<string, string>();
  for (const folder of folders) {
    const key = folderKey(folder.path);
    if (folder.icon && !icons.has(key)) icons.set(key, folder.icon);
  }
  return icons;
}

function buildImportPlan(options: ImportPlanOptions): ImportPlan {
  const normalized = options.normalized;
  const truncated = options.truncated ?? 0;
  const mode: ImportMode = options.mode ?? 'merge';
  const allowReplace = options.allowReplace === true;
  const currentCategories = Array.isArray(options.currentCategories)
    ? options.currentCategories
    : null;
  const hasCurrent = currentCategories !== null;
  const selectedFolders = new Set(options.selectedFolderIds);
  const duplicateChoices = options.duplicateChoices ?? {};

  const { folders, sites } = flattenImportCategories(normalized.categories);
  const duplicates = findDuplicateGroups(sites);

  const selectedSiteIds = new Set<string>();
  for (const site of sites) {
    if (selectedFolders.has(site.folderId)) selectedSiteIds.add(site.id);
  }

  const duplicateDropped = new Set<string>();
  for (const group of duplicates) {
    const selectedInGroup = group.siteIds.filter((id) => selectedSiteIds.has(id));
    if (selectedInGroup.length < 2) continue;
    const choice = duplicateChoices[group.url];
    let kept: string[];
    if (choice === 'all') kept = selectedInGroup;
    else if (choice && selectedInGroup.includes(choice)) kept = [choice];
    else kept = [selectedInGroup[0]];
    const keptSet = new Set(kept);
    for (const id of selectedInGroup) {
      if (!keptSet.has(id)) duplicateDropped.add(id);
    }
  }

  const currentSites = flattenCurrentSites(currentCategories);
  const currentUrls = new Set(currentSites.map((site) => site.url));
  const currentByKey = new Map<string, ConflictSite>();
  for (const site of currentSites) {
    const key = `${folderKey(site.folderPath)}\u0001${site.name}`;
    if (!currentByKey.has(key)) currentByKey.set(key, site);
  }

  const icons = buildIconsMap(folders);
  const entries: PlanEntry[] = [];
  const summary: ImportPlanSummary = {
    add: 0,
    replace: 0,
    ignore: 0,
    keep: 0,
    remove: 0,
    unselected: 0,
    duplicate: 0,
    alreadyExists: 0,
    replaceDisabled: 0,
  };

  const outputCategories: BookmarkCategory[] =
    mode === 'merge' && currentCategories ? (cloneCategories(currentCategories) as never) : [];
  const outputTop = outputCategories as unknown as AnyRecord[];

  const keptSelectedUrls = new Set<string>();

  for (const site of sites) {
    const base = {
      siteId: site.id,
      folderId: site.folderId,
      folderPath: site.folderPath,
      name: site.name,
      url: site.url,
    };

    if (!selectedFolders.has(site.folderId)) {
      entries.push({ ...base, status: 'ignore', reason: 'unselected' });
      summary.ignore += 1;
      summary.unselected += 1;
      continue;
    }
    if (duplicateDropped.has(site.id)) {
      entries.push({ ...base, status: 'ignore', reason: 'duplicate' });
      summary.ignore += 1;
      summary.duplicate += 1;
      continue;
    }

    const conflictKey = `${folderKey(site.folderPath)}\u0001${site.name}`;
    const conflictCandidate = currentByKey.get(conflictKey);
    const conflict =
      conflictCandidate && conflictCandidate.url !== site.url ? conflictCandidate : undefined;

    if (mode === 'merge') {
      if (hasCurrent && currentUrls.has(site.url)) {
        entries.push({ ...base, status: 'ignore', reason: 'already-exists' });
        summary.ignore += 1;
        summary.alreadyExists += 1;
        continue;
      }
      if (conflict) {
        if (!allowReplace) {
          entries.push({
            ...base,
            status: 'ignore',
            reason: 'replace-disabled',
            conflict,
          });
          summary.ignore += 1;
          summary.replaceDisabled += 1;
          continue;
        }
        entries.push({ ...base, status: 'replace', reason: 'replaced', conflict });
        summary.replace += 1;
        const category = findFolder(outputTop, site.folderPath);
        if (category) replaceSite(category, site);
        continue;
      }
      entries.push({ ...base, status: 'add', reason: 'added' });
      summary.add += 1;
      const category = ensureFolder(outputTop, site.folderPath, icons);
      appendSite(category, site);
      continue;
    }

    // 替换整个书签页：以本次勾选结果为准，同时标出与当前配置的对应关系。
    keptSelectedUrls.add(site.url);
    if (hasCurrent && currentUrls.has(site.url)) {
      entries.push({ ...base, status: 'keep', reason: 'kept' });
      summary.keep += 1;
    } else if (conflict) {
      entries.push({ ...base, status: 'replace', reason: 'replaced', conflict });
      summary.replace += 1;
    } else {
      entries.push({ ...base, status: 'add', reason: 'added' });
      summary.add += 1;
    }
    const category = ensureFolder(outputTop, site.folderPath, icons);
    appendSite(category, site);
  }

  const removed: RemovedSite[] = [];
  if (mode === 'replace-page' && hasCurrent) {
    for (const currentSite of currentSites) {
      if (!keptSelectedUrls.has(currentSite.url)) removed.push(currentSite);
    }
  }
  summary.remove = removed.length;

  return {
    mode,
    normalized,
    truncated,
    duplicates,
    folders,
    sites,
    entries,
    removed,
    summary,
    outputCategories,
    hasCurrent,
  };
}

function buildPreviewResult(input: {
  file: string;
  sha256: string;
  bytes: number;
  normalized: { valid: number; skipped: number };
  truncated?: number;
  diagnostics: PreviewDiagnostic[];
  changedFiles: string[];
  configInitialized: boolean;
}): PreviewResult {
  return {
    schemaVersion: resultSchema.schemaVersion,
    status: 'succeeded',
    baseCommit: null,
    input: { file: input.file, sha256: input.sha256, bytes: input.bytes },
    counts: {
      valid: input.normalized.valid,
      skipped: input.normalized.skipped,
      truncated: input.truncated ?? 0,
    },
    outputs: { bookmarksYml: 'config/user/pages/bookmarks.yml', siteYml: null },
    changedFiles: input.changedFiles,
    configInitialized: input.configInitialized,
    diagnostics: input.diagnostics,
  };
}

function buildPlanDiagnostics(plan: ImportPlan): PreviewDiagnostic[] {
  const diagnostics: PreviewDiagnostic[] = [];
  const invalid: InvalidBookmark[] = plan.normalized.invalid;
  if (invalid.length > 0) {
    diagnostics.push({
      code: 'invalid_links_skipped',
      message: `已忽略 ${invalid.length} 条无效链接（名称为空、地址为空或非 http/https）`,
    });
  }
  if (plan.truncated > 0) {
    diagnostics.push({
      code: 'folders_truncated',
      message: `有 ${plan.truncated} 个超过 4 层的文件夹被截断，深层内容未导入`,
    });
  }
  if (plan.summary.duplicate > 0) {
    diagnostics.push({
      code: 'duplicates_ignored',
      message: `按当前重复项选择忽略 ${plan.summary.duplicate} 条重复链接`,
    });
  }
  if (plan.summary.unselected > 0) {
    diagnostics.push({
      code: 'folders_unselected',
      message: `有 ${plan.summary.unselected} 条链接位于未勾选目录，未导入`,
    });
  }
  if (plan.mode === 'replace-page' && plan.removed.length > 0) {
    diagnostics.push({
      code: 'existing_bookmarks_removed',
      message: `替换整个书签页将移除当前配置中的 ${plan.removed.length} 条书签`,
    });
  }
  return diagnostics;
}

export { buildImportPlan, buildPlanDiagnostics, buildPreviewResult, flattenCurrentSites };
export type {
  ConflictSite,
  ImportMode,
  ImportPlan,
  ImportPlanOptions,
  ImportPlanSummary,
  PlanEntry,
  PlanReason,
  PlanStatus,
  PreviewDiagnostic,
  PreviewResult,
  RemovedSite,
};
