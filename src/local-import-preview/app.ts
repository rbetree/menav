// 本地书签导入预览页面：解析、目录勾选、重复与差异计算、导出全部在浏览器内完成；写文件只走本机 CLI 服务。
import yaml from 'js-yaml';

import { generateBookmarksYaml } from '../lib/bookmarks/serializer.ts';
import { upsertBookmarksNavText } from '../lib/bookmarks/nav.ts';
import { createZip } from '../lib/bookmarks/zip.ts';
import {
  MAX_BOOKMARK_INPUT_BYTES,
  checkImportLimits,
  flattenImportCategories,
  findDuplicateGroups,
} from '../lib/bookmarks/import-rules.ts';
import type {
  DuplicateGroup,
  ImportFolder,
  ImportSite,
  NormalizedBookmarks,
} from '../lib/bookmarks/import-rules.ts';
import {
  buildImportPlan,
  buildPlanDiagnostics,
  buildPreviewResult,
} from '../lib/bookmarks/import-plan.ts';
import type { ImportMode, ImportPlan } from '../lib/bookmarks/import-plan.ts';

type PreviewBackup = {
  id: string;
  createdAt: string;
  label: string;
  configDirBefore: string;
  configUserCreated: boolean;
  changedFiles: string[];
  appliedAt: string | null;
  restoredAt: string | null;
};

type ServerState = {
  configDirRel: string | null;
  bookmarksYmlRel: string | null;
  bookmarksYml: string | null;
  bookmarksSha256: string | null;
  siteYmlRel: string | null;
  siteYml: string | null;
  siteHasBookmarksNav: boolean;
  configUserExists: boolean;
  backups: PreviewBackup[];
};

type CurrentPage = {
  title?: string;
  subtitle?: string;
  template?: string;
  categories?: unknown[];
};

type ParsedInput = {
  normalized: NormalizedBookmarks;
  truncated: number;
};

type ParseState = 'idle' | 'reading' | 'parsing' | 'done' | 'error' | 'cancelled';

type AppState = {
  loaded: boolean;
  server: ServerState | null;
  currentPage: CurrentPage | null;
  currentError: string | null;
  parseState: ParseState;
  parseError: string | null;
  limitIssues: string[];
  file: { name: string; bytes: number; sha256: string } | null;
  parsed: ParsedInput | null;
  folders: ImportFolder[];
  sites: ImportSite[];
  duplicates: DuplicateGroup[];
  selectedFolders: Set<string>;
  duplicateChoices: Record<string, string>;
  mode: ImportMode;
  allowReplace: boolean;
  busy: boolean;
  message: { kind: 'ok' | 'error' | 'info'; text: string } | null;
};

const MAX_DETAIL_ROWS = 200;
const PACKAGE_README = [
  'MeNav 本地书签导入配置包',
  '',
  '说明：',
  '1. 本包由本机浏览器本地预览生成，导出过程未向任何外部地址发送书签、标题或域名。',
  '2. 解压到仓库根目录会覆盖 config/user/ 下的同名文件；覆盖前请自行备份现有 config/user/。',
  '3. 覆盖后在仓库根目录运行 npm run build 构建站点；发布需另行触发。',
  '4. import-result.json 沿用书签导入结果字段，仅记录本次预览的计数与诊断，不会被自动发布流程消费。',
  '',
].join('\n');

const state: AppState = {
  loaded: false,
  server: null,
  currentPage: null,
  currentError: null,
  parseState: 'idle',
  parseError: null,
  limitIssues: [],
  file: null,
  parsed: null,
  folders: [],
  sites: [],
  duplicates: [],
  selectedFolders: new Set(),
  duplicateChoices: {},
  mode: 'merge',
  allowReplace: false,
  busy: false,
  message: null,
};

let activeWorker: Worker | null = null;
let workerSeq = 0;
let parseToken = 0;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatTime(iso: string | null): string {
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function parseCurrentPage(server: ServerState | null): {
  page: CurrentPage | null;
  error: string | null;
} {
  if (!server || !server.bookmarksYml) return { page: null, error: null };
  try {
    const docs = yaml.loadAll(server.bookmarksYml);
    const loaded = docs.length > 0 ? docs[0] : undefined;
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
      return { page: null, error: '当前书签页配置顶层不是对象，请先修复后再导入' };
    }
    const record = loaded as Record<string, unknown>;
    return {
      page: {
        title: typeof record.title === 'string' ? record.title : undefined,
        subtitle: typeof record.subtitle === 'string' ? record.subtitle : undefined,
        template: typeof record.template === 'string' ? record.template : undefined,
        categories: Array.isArray(record.categories) ? record.categories : undefined,
      },
      error: null,
    };
  } catch (error) {
    return {
      page: null,
      error: `当前书签页配置无法解析：${getErrorMessage(error)}`,
    };
  }
}

function applyServerState(server: ServerState): void {
  state.server = server;
  const parsed = parseCurrentPage(server);
  state.currentPage = parsed.page;
  state.currentError = parsed.error;
}

async function refreshState(): Promise<void> {
  const response = await fetch('/api/state');
  const data = (await response.json()) as { ok?: boolean; state?: ServerState; message?: string };
  if (!data.ok || !data.state) throw new Error(data.message || '读取本地配置状态失败');
  applyServerState(data.state);
}

async function postJson(path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await response.json()) as Record<string, unknown>;
}

function currentCategories(): unknown[] | null {
  if (!state.currentPage) return null;
  return Array.isArray(state.currentPage.categories) ? state.currentPage.categories : [];
}

function computePlan(): ImportPlan | null {
  if (!state.parsed) return null;
  return buildImportPlan({
    normalized: state.parsed.normalized,
    truncated: state.parsed.truncated,
    currentCategories: currentCategories(),
    selectedFolderIds: [...state.selectedFolders],
    duplicateChoices: state.duplicateChoices,
    mode: state.mode,
    allowReplace: state.allowReplace,
  });
}

function canExport(plan: ImportPlan | null): boolean {
  return Boolean(
    plan &&
    state.parsed &&
    state.parsed.normalized.valid > 0 &&
    state.limitIssues.length === 0 &&
    !state.parseError &&
    !state.currentError &&
    !state.busy
  );
}

function buildYaml(plan: ImportPlan): string | null {
  return generateBookmarksYaml(
    { categories: plan.outputCategories },
    {
      deterministic: true,
      title: state.currentPage?.title ?? '我的书签',
      subtitle: state.currentPage?.subtitle ?? '从浏览器导入的书签收藏',
      template: state.currentPage?.template ?? 'bookmarks',
    }
  );
}

function downloadBlob(filename: string, data: BlobPart | Uint8Array, type: string): void {
  const blob = new Blob([data as BlobPart], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function timestampForName(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function cancelParsing(): void {
  parseToken += 1;
  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = null;
  }
  if (state.parseState === 'reading' || state.parseState === 'parsing') {
    state.parseState = 'cancelled';
    state.message = { kind: 'info', text: '已取消解析，未读取或上传任何内容。' };
  }
  render();
}

function resetParsed(keepFile = false): void {
  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = null;
  }
  state.parsed = null;
  state.folders = [];
  state.sites = [];
  state.duplicates = [];
  state.selectedFolders = new Set();
  state.duplicateChoices = {};
  state.parseError = null;
  state.limitIssues = [];
  if (!keepFile) {
    state.file = null;
    state.parseState = 'idle';
  }
}

function collectDescendantIds(folderId: string): string[] {
  const result: string[] = [];
  const stack = [folderId];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    const folder = state.folders.find((item) => item.id === current);
    if (!folder) continue;
    for (const childId of folder.childIds) {
      result.push(childId);
      stack.push(childId);
    }
  }
  return result;
}

function countSitesInFolder(folderId: string): number {
  const folder = state.folders.find((item) => item.id === folderId);
  if (!folder) return 0;
  let count = folder.siteIds.length;
  for (const childId of folder.childIds) count += countSitesInFolder(childId);
  return count;
}

function selectAllFolders(selected: boolean): void {
  state.selectedFolders = selected ? new Set(state.folders.map((folder) => folder.id)) : new Set();
  render();
}

function toggleFolder(folderId: string, checked: boolean): void {
  const ids = [folderId, ...collectDescendantIds(folderId)];
  for (const id of ids) {
    if (checked) state.selectedFolders.add(id);
    else state.selectedFolders.delete(id);
  }
  render();
}

function parseInWorker(
  html: string,
  token: number
): Promise<{ normalized: NormalizedBookmarks; truncated: number } | null> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker('/assets/worker.js', { type: 'module' });
    } catch (error) {
      state.parseState = 'error';
      state.parseError = `无法启动解析线程：${getErrorMessage(error)}`;
      render();
      resolve(null);
      return;
    }
    activeWorker = worker;
    const id = ++workerSeq;
    worker.onmessage = (event: MessageEvent) => {
      if (activeWorker === worker) activeWorker = null;
      worker.terminate();
      if (token !== parseToken) {
        resolve(null);
        return;
      }
      const data = event.data as {
        id?: number;
        ok?: boolean;
        normalized?: NormalizedBookmarks;
        truncated?: number;
        message?: string;
      };
      if (!data || data.id !== id) {
        resolve(null);
        return;
      }
      if (!data.ok || !data.normalized) {
        state.parseState = 'error';
        state.parseError = `解析失败：${data.message || '未知错误'}`;
        render();
        resolve(null);
        return;
      }
      resolve({ normalized: data.normalized, truncated: data.truncated ?? 0 });
    };
    worker.onerror = () => {
      if (activeWorker === worker) activeWorker = null;
      worker.terminate();
      if (token !== parseToken) {
        resolve(null);
        return;
      }
      state.parseState = 'error';
      state.parseError = '解析线程异常退出，请重试或缩小文件';
      render();
      resolve(null);
    };
    worker.postMessage({ id, html });
  });
}

async function handleFile(file: File): Promise<void> {
  parseToken += 1;
  const token = parseToken;
  resetParsed(true);
  state.message = null;
  state.parseState = 'reading';
  state.file = { name: file.name, bytes: file.size, sha256: '' };
  render();

  if (file.size > MAX_BOOKMARK_INPUT_BYTES) {
    state.parseState = 'error';
    state.parseError = `文件大小 ${formatBytes(file.size)} 超过上限 ${formatBytes(MAX_BOOKMARK_INPUT_BYTES)}，请拆分书签后再导出`;
    render();
    return;
  }
  if (!/\.html?$/i.test(file.name)) {
    state.parseState = 'error';
    state.parseError = '请选择浏览器导出的 .html 或 .htm 书签文件';
    render();
    return;
  }

  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch (error) {
    if (token !== parseToken) return;
    state.parseState = 'error';
    state.parseError = `读取文件失败：${getErrorMessage(error)}`;
    render();
    return;
  }
  if (token !== parseToken) return;

  let sha256 = '';
  try {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    sha256 = '';
  }
  if (token !== parseToken) return;

  const bytes = new Uint8Array(buffer);
  const html = new TextDecoder('utf-8').decode(bytes);
  state.file = { name: file.name, bytes: bytes.length, sha256 };
  state.parseState = 'parsing';
  render();

  const result = await parseInWorker(html, token);
  if (!result || token !== parseToken) return;

  state.parsed = result;
  state.parseState = 'done';
  state.limitIssues = checkImportLimits({
    bytes: bytes.length,
    valid: result.normalized.valid,
  }).issues.map((issue) => issue.message);

  const { folders, sites } = flattenImportCategories(result.normalized.categories);
  state.folders = folders;
  state.sites = sites;
  state.duplicates = findDuplicateGroups(sites);
  state.selectedFolders = new Set(folders.map((folder) => folder.id));
  state.duplicateChoices = {};

  if (state.limitIssues.length > 0) {
    state.parseError = state.limitIssues.join('；');
  } else if (result.normalized.valid === 0) {
    state.parseError =
      '未解析出有效书签：请确认文件是浏览器导出的 Netscape 书签 HTML（包含 DL/DT 目录结构）';
  }
  render();
}

async function downloadYaml(plan: ImportPlan): Promise<void> {
  const yamlText = buildYaml(plan);
  if (!yamlText) {
    state.message = { kind: 'error', text: '生成 YAML 失败' };
    render();
    return;
  }
  downloadBlob('bookmarks.yml', yamlText, 'text/yaml;charset=utf-8');
  state.message = { kind: 'ok', text: '已下载 bookmarks.yml（仅在本机生成，未上传）。' };
  render();
}

async function downloadPackage(plan: ImportPlan): Promise<void> {
  const yamlText = buildYaml(plan);
  if (!yamlText) {
    state.message = { kind: 'error', text: '生成 YAML 失败' };
    render();
    return;
  }
  try {
    const response = await fetch('/api/config-files');
    const data = (await response.json()) as {
      ok?: boolean;
      message?: string;
      files?: Array<{ rel: string; content: string }>;
    };
    if (!data.ok || !Array.isArray(data.files)) {
      throw new Error(data.message || '读取当前配置失败');
    }
    const files = new Map<string, string>();
    for (const file of data.files) files.set(file.rel, file.content);
    const siteRaw = files.get('site.yml');
    if (typeof siteRaw !== 'string') {
      throw new Error('当前配置缺少 site.yml，无法生成完整配置包');
    }
    files.set('pages/bookmarks.yml', yamlText);
    const nav = upsertBookmarksNavText(siteRaw);
    let siteChanged = false;
    if (nav.result.updated) {
      files.set('site.yml', nav.content);
      siteChanged = true;
    } else if (nav.result.reason !== 'already_present') {
      throw new Error(`site.yml 无法自动补充书签导航：${nav.result.reason}`);
    }

    const changedFiles = [
      'config/user/pages/bookmarks.yml',
      ...(siteChanged ? ['config/user/site.yml'] : []),
    ];
    const result = buildPreviewResult({
      file: state.file?.name ?? 'unknown.html',
      sha256: state.file?.sha256 ?? '',
      bytes: state.file?.bytes ?? 0,
      normalized: plan.normalized,
      truncated: plan.truncated,
      diagnostics: buildPlanDiagnostics(plan),
      changedFiles,
      configInitialized: !(state.server?.configUserExists ?? false),
    });

    const entries = [...files.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([rel, content]) => ({ path: `config/user/${rel}`, content }));
    entries.push({ path: 'import-result.json', content: `${JSON.stringify(result, null, 2)}\n` });
    entries.push({ path: 'README.txt', content: PACKAGE_README });
    const zip = createZip(entries);
    downloadBlob(`menav-bookmarks-config-${timestampForName()}.zip`, zip, 'application/zip');
    state.message = {
      kind: 'ok',
      text: `已下载配置包（${entries.length} 个文件，含完整 config/user 与 import-result.json）。`,
    };
  } catch (error) {
    state.message = { kind: 'error', text: `生成配置包失败：${getErrorMessage(error)}` };
  }
  render();
}

async function backupCurrent(): Promise<void> {
  state.busy = true;
  render();
  try {
    const data = await postJson('/api/backup', {});
    if (data.ok && data.state) {
      applyServerState(data.state as ServerState);
      const backup = data.backup as PreviewBackup | undefined;
      state.message = {
        kind: 'ok',
        text: `已备份当前配置：dev/bookmark-import-backups/${backup?.id ?? ''}`,
      };
    } else {
      state.message = { kind: 'error', text: String(data.message || '备份失败') };
    }
  } catch (error) {
    state.message = { kind: 'error', text: `备份失败：${getErrorMessage(error)}` };
  }
  state.busy = false;
  render();
}

async function applyPlan(plan: ImportPlan): Promise<void> {
  const yamlText = buildYaml(plan);
  if (!yamlText) {
    state.message = { kind: 'error', text: '生成 YAML 失败' };
    render();
    return;
  }
  if (
    state.mode === 'replace-page' &&
    plan.removed.length > 0 &&
    !window.confirm(`替换整个书签页将移除当前配置中的 ${plan.removed.length} 条书签，确认继续？`)
  ) {
    return;
  }
  state.busy = true;
  render();
  try {
    const data = await postJson('/api/apply', {
      yaml: yamlText,
      input: state.file,
      counts: {
        valid: plan.normalized.valid,
        skipped: plan.normalized.skipped,
        truncated: plan.truncated,
      },
      diagnostics: buildPlanDiagnostics(plan),
    });
    if (data.state) applyServerState(data.state as ServerState);
    if (data.ok) {
      const changedFiles = Array.isArray(data.changedFiles) ? (data.changedFiles as string[]) : [];
      if (changedFiles.length === 0) {
        state.message = { kind: 'info', text: '导出内容与当前配置一致，未写入任何文件。' };
      } else {
        state.message = {
          kind: 'ok',
          text: `已应用到本地配置：写入 ${changedFiles.length} 个文件（备份 ${String(data.backupId)}）。可在仓库根目录运行 npm run build 构建站点。`,
        };
      }
    } else {
      const issues = Array.isArray(data.issues)
        ? (data.issues as Array<{ path?: string; message?: string }>)
        : [];
      const detail = issues
        .map((issue) => `${issue.path ? `${issue.path}: ` : ''}${issue.message ?? ''}`)
        .join('；');
      state.message = {
        kind: 'error',
        text: `应用失败，未修改任何文件：${detail || '配置校验未通过'}`,
      };
    }
  } catch (error) {
    state.message = { kind: 'error', text: `应用失败：${getErrorMessage(error)}` };
  }
  state.busy = false;
  render();
}

async function undoLast(): Promise<void> {
  state.busy = true;
  render();
  try {
    const data = await postJson('/api/undo', {});
    if (data.ok) {
      if (data.state) applyServerState(data.state as ServerState);
      const restoredFiles = Array.isArray(data.restoredFiles)
        ? (data.restoredFiles as string[])
        : [];
      const detail = data.removedConfigUser
        ? '并移除本次新建的 config/user'
        : restoredFiles.length > 0
          ? `已恢复 ${restoredFiles.join('、')}`
          : '当前配置未发生变化';
      state.message = { kind: 'ok', text: `已撤销备份 ${String(data.backupId)}，${detail}。` };
    } else {
      state.message = { kind: 'error', text: String(data.message || '撤销失败') };
    }
  } catch (error) {
    state.message = { kind: 'error', text: `撤销失败：${getErrorMessage(error)}` };
  }
  state.busy = false;
  render();
}

function resetChoices(): void {
  state.selectedFolders = new Set(state.folders.map((folder) => folder.id));
  state.duplicateChoices = {};
  state.mode = 'merge';
  state.allowReplace = false;
  state.message = { kind: 'info', text: '已重置目录勾选、重复项选择与对比模式。' };
  render();
}

function renderHeader(): string {
  return [
    '<header>',
    '<h1>MeNav 本地书签导入预览</h1>',
    '<p class="subtitle">选择浏览器导出的书签 HTML → 本机解析 → 勾选目录 → 预览重复与差异 → 备份 → 下载 YAML 或配置包 → 应用或撤销。</p>',
    '<p class="muted" data-testid="privacy-note">全程只在本机浏览器与本机服务之间通信：不加载外部图片、图标或字体，不上传书签内容，不预取 favicon。发布需另行触发。</p>',
    '</header>',
  ].join('');
}

function renderFileSection(): string {
  const parsing = state.parseState === 'reading' || state.parseState === 'parsing';
  const file = state.file;
  const fileInfo = file
    ? `<p class="muted" data-testid="file-info">已选择：${esc(file.name)}（${esc(formatBytes(file.bytes))}${file.sha256 ? `，SHA-256 ${esc(file.sha256.slice(0, 12))}…` : ''}）</p>`
    : '';
  const statusText = parsing
    ? `<p class="chip warn" data-testid="parse-status">${state.parseState === 'reading' ? '正在读取文件…' : '正在本机解析…'}</p>`
    : '';
  const errorText = state.parseError
    ? `<p class="message error" data-testid="parse-error">${esc(state.parseError)}</p>`
    : '';
  const cancelButton = parsing
    ? '<button type="button" data-action="cancel-parse" data-testid="cancel-parse">取消解析</button>'
    : '';
  const resetButton =
    state.file || state.parsed
      ? '<button type="button" data-action="reset-file">清空文件</button>'
      : '';
  return [
    '<section class="section" data-testid="file-section">',
    '<h2>1. 选择书签 HTML</h2>',
    '<div class="drop-zone" data-drop-zone>',
    '<p>拖拽书签 HTML 到这里，或在本机选择文件。</p>',
    '<input type="file" id="file-input" accept=".html,.htm,text/html" data-testid="file-input" />',
    '</div>',
    `<div class="row">${cancelButton}${resetButton}</div>`,
    fileInfo,
    statusText,
    errorText,
    `<p class="muted">大小上限 ${esc(formatBytes(MAX_BOOKMARK_INPUT_BYTES))}；解析在浏览器 Worker 内进行，可随时取消。</p>`,
    '</section>',
  ].join('');
}

function renderInvalidRows(plan: ImportPlan): string {
  const invalid = plan.normalized.invalid;
  if (invalid.length === 0) return '';
  const reasonLabel: Record<string, string> = {
    'empty-name': '名称为空',
    'empty-url': '地址为空',
    'unsafe-url': '非 http/https 地址',
  };
  const rows = invalid
    .slice(0, MAX_DETAIL_ROWS)
    .map(
      (item) =>
        `<tr data-testid="invalid-entry" data-reason="${esc(item.reason)}"><td>${esc(item.folderPath.join(' / '))}</td><td>${esc(item.name)}</td><td class="url">${esc(item.url)}</td><td>${esc(reasonLabel[item.reason] ?? item.reason)}</td></tr>`
    );
  const more =
    invalid.length > MAX_DETAIL_ROWS
      ? `<p class="muted">另有 ${invalid.length - MAX_DETAIL_ROWS} 条未显示。</p>`
      : '';
  return [
    '<details class="details" open>',
    `<summary>无效链接（${invalid.length} 条，已忽略）</summary>`,
    '<table><thead><tr><th>文件夹</th><th>名称</th><th>URL</th><th>原因</th></tr></thead><tbody>',
    rows.join(''),
    '</tbody></table>',
    more,
    '</details>',
  ].join('');
}

function renderParsedSection(plan: ImportPlan): string {
  const { normalized, truncated } = plan;
  const chips = [
    `<span class="chip ok" data-testid="count-valid" data-valid="${normalized.valid}">有效链接 ${normalized.valid}</span>`,
    `<span class="chip ${normalized.skipped > 0 ? 'warn' : ''}" data-testid="count-skipped" data-skipped="${normalized.skipped}">无效链接 ${normalized.skipped}</span>`,
    `<span class="chip ${truncated > 0 ? 'warn' : ''}" data-testid="count-truncated" data-truncated="${truncated}">超限文件夹 ${truncated}（超过 4 层截断）</span>`,
  ].join('');
  return [
    '<section class="section" data-testid="parse-summary"',
    ` data-valid="${normalized.valid}" data-skipped="${normalized.skipped}" data-truncated="${truncated}">`,
    '<h2>2. 解析结果</h2>',
    `<div class="chips">${chips}</div>`,
    truncated > 0
      ? '<p class="message info">有文件夹超过 4 层嵌套，深层子文件夹已被截断；如需保留请先在浏览器中整理书签层级。</p>'
      : '',
    renderInvalidRows(plan),
    '</section>',
  ].join('');
}

function renderFolderTree(parentId: string | null): string {
  const folders = state.folders.filter((folder) => folder.parentId === parentId);
  if (folders.length === 0) return '';
  const items = folders.map((folder) => {
    const descendants = collectDescendantIds(folder.id);
    const allSelected =
      state.selectedFolders.has(folder.id) &&
      descendants.every((id) => state.selectedFolders.has(id));
    const someSelected =
      state.selectedFolders.has(folder.id) ||
      descendants.some((id) => state.selectedFolders.has(id));
    const indeterminate = !allSelected && someSelected;
    const depthClass = `folder-depth-${Math.min(folder.depth, 4)}`;
    return [
      '<li>',
      `<div class="folder-item ${depthClass}">`,
      '<label>',
      `<input type="checkbox" data-action="toggle-folder" data-folder-id="${esc(folder.id)}" data-folder-path="${esc(folder.path.join(' / '))}" data-testid="folder-checkbox" ${allSelected ? 'checked' : ''} ${indeterminate ? 'data-indeterminate="true"' : ''} />`,
      `<span>${esc(folder.path.join(' / ') || folder.name)}</span>`,
      '</label>',
      `<span class="folder-count">${countSitesInFolder(folder.id)} 条</span>`,
      '</div>',
      renderFolderTree(folder.id),
      '</li>',
    ].join('');
  });
  return `<ul class="folder-tree">${items.join('')}</ul>`;
}

function renderFoldersSection(): string {
  return [
    '<section class="section" data-testid="folders-section">',
    '<h2>3. 勾选目录</h2>',
    '<div class="row">',
    '<button type="button" data-action="select-all-folders" data-testid="select-all-folders">全选目录</button>',
    '<button type="button" data-action="select-no-folders" data-testid="select-no-folders">全不选</button>',
    `<span class="muted">已勾选 ${state.selectedFolders.size} / ${state.folders.length} 个目录</span>`,
    '</div>',
    renderFolderTree(null),
    '</section>',
  ].join('');
}

function renderDuplicatesSection(plan: ImportPlan): string {
  const groups = plan.duplicates;
  if (groups.length === 0) {
    return [
      '<section class="section" data-testid="duplicates-section">',
      '<h2>4. 重复项</h2>',
      '<p class="muted">未发现重复链接（按完整 URL 比较，保留查询参数与片段）。</p>',
      '</section>',
    ].join('');
  }
  const siteById = new Map(state.sites.map((site) => [site.id, site]));
  const cards = groups.map((group, index) => {
    const choice = state.duplicateChoices[group.url] ?? group.siteIds[0];
    const options = group.siteIds.map((siteId, siteIndex) => {
      const site = siteById.get(siteId);
      const folderText = site ? site.folderPath.join(' / ') : '';
      const nameText = site ? site.name : '';
      const label =
        siteIndex === 0
          ? `保留第 1 条：${folderText} — ${nameText}`
          : `保留此条：${folderText} — ${nameText}`;
      return `<label><input type="radio" name="dup-${index}" value="${esc(siteId)}" data-action="duplicate-choice" data-url="${esc(group.url)}" data-testid="duplicate-option" ${choice === siteId ? 'checked' : ''} /> <span>${esc(label)}</span></label>`;
    });
    options.push(
      `<label><input type="radio" name="dup-${index}" value="all" data-action="duplicate-choice" data-url="${esc(group.url)}" data-testid="duplicate-option" ${choice === 'all' ? 'checked' : ''} /> <span>全部保留（${group.siteIds.length} 条）</span></label>`
    );
    const occurrences = group.siteIds
      .map((siteId) => {
        const site = siteById.get(siteId);
        if (!site) return '';
        return `<li>${esc(site.folderPath.join(' / '))} — ${esc(site.name)} — <span class="url">${esc(site.url)}</span></li>`;
      })
      .join('');
    return [
      `<div class="duplicate-group" data-testid="duplicate-group" data-url="${esc(group.url)}" data-cross-folder="${group.crossFolder ? 'true' : 'false'}">`,
      `<div><span class="url">${esc(group.url)}</span> ${group.crossFolder ? '<span class="chip warn">跨目录重复</span>' : ''}</div>`,
      `<ul class="muted">${occurrences}</ul>`,
      `<div class="options">${options.join('')}</div>`,
      '</div>',
    ].join('');
  });
  return [
    '<section class="section" data-testid="duplicates-section">',
    '<h2>4. 重复项</h2>',
    `<p class="muted">发现 ${groups.length} 组重复链接（按完整 URL 比较，保留查询参数与片段）。默认每组只保留第 1 条，可改为保留指定条目或全部保留。</p>`,
    cards.join(''),
    '</section>',
  ].join('');
}

function reasonLabel(reason: string): string {
  const labels: Record<string, string> = {
    added: '新增',
    replaced: '替换',
    kept: '保留',
    'already-exists': '当前配置已有相同地址',
    'replace-disabled': '同名不同地址（未允许替换）',
    duplicate: '重复链接',
    unselected: '未勾选目录',
  };
  return labels[reason] ?? reason;
}

function renderSiteTable(rows: string[], headers: string[]): string {
  if (rows.length === 0) return '';
  return [
    '<table><thead><tr>',
    headers.map((header) => `<th>${esc(header)}</th>`).join(''),
    '</tr></thead><tbody>',
    rows.join(''),
    '</tbody></table>',
  ].join('');
}

function renderDiffSection(plan: ImportPlan): string {
  const server = state.server;
  const sourceText = server?.bookmarksYmlRel
    ? `当前配置：${server.bookmarksYmlRel}（${server.configDirRel}）`
    : '当前没有书签页配置，导出将生成新页面。';
  const entries = plan.entries;
  const adds = entries.filter((entry) => entry.status === 'add');
  const replaces = entries.filter((entry) => entry.status === 'replace');
  const ignores = entries.filter((entry) => entry.status === 'ignore');
  const keeps = entries.filter((entry) => entry.status === 'keep');
  const limitRows = <T>(list: T[]): T[] => list.slice(0, MAX_DETAIL_ROWS);
  const more = (total: number): string =>
    total > MAX_DETAIL_ROWS
      ? `<p class="muted">另有 ${total - MAX_DETAIL_ROWS} 条未显示。</p>`
      : '';

  const addRows = limitRows(adds).map(
    (entry) =>
      `<tr data-testid="diff-entry" data-status="add" data-reason="${esc(entry.reason)}" data-url="${esc(entry.url)}"><td>${esc(entry.folderPath.join(' / '))}</td><td>${esc(entry.name)}</td><td class="url">${esc(entry.url)}</td></tr>`
  );
  const replaceRows = limitRows(replaces).map(
    (entry) =>
      `<tr data-testid="diff-entry" data-status="replace" data-reason="${esc(entry.reason)}" data-url="${esc(entry.url)}"><td>${esc(entry.folderPath.join(' / '))}</td><td>${esc(entry.name)}</td><td class="url">${esc(entry.conflict?.url ?? '')}</td><td class="url">${esc(entry.url)}</td></tr>`
  );
  const ignoreRows = limitRows(ignores).map(
    (entry) =>
      `<tr data-testid="diff-entry" data-status="ignore" data-reason="${esc(entry.reason)}" data-url="${esc(entry.url)}"><td>${esc(entry.folderPath.join(' / '))}</td><td>${esc(entry.name)}</td><td class="url">${esc(entry.url)}</td><td>${esc(reasonLabel(entry.reason))}</td></tr>`
  );
  const keepRows = limitRows(keeps).map(
    (entry) =>
      `<tr data-testid="diff-entry" data-status="keep" data-reason="${esc(entry.reason)}" data-url="${esc(entry.url)}"><td>${esc(entry.folderPath.join(' / '))}</td><td>${esc(entry.name)}</td><td class="url">${esc(entry.url)}</td></tr>`
  );
  const removeRows = limitRows(plan.removed).map(
    (site) =>
      `<tr data-testid="removed-entry" data-url="${esc(site.url)}"><td>${esc(site.folderPath.join(' / '))}</td><td>${esc(site.name)}</td><td class="url">${esc(site.url)}</td></tr>`
  );

  const summary = plan.summary;
  return [
    '<section class="section" data-testid="diff-section">',
    '<h2>5. 对照当前配置预览</h2>',
    `<p class="muted" data-testid="current-source">${esc(sourceText)}</p>`,
    state.currentError
      ? `<p class="message error" data-testid="current-error">${esc(state.currentError)}</p>`
      : '',
    '<fieldset class="fieldset">',
    '<legend>对比模式</legend>',
    `<label class="inline"><input type="radio" name="mode" value="merge" data-action="set-mode" data-testid="mode-merge" ${state.mode === 'merge' ? 'checked' : ''} /> 合并到当前配置（默认，保留现有书签）</label><br />`,
    `<label class="inline"><input type="radio" name="mode" value="replace-page" data-action="set-mode" data-testid="mode-replace" ${state.mode === 'replace-page' ? 'checked' : ''} /> 替换整个书签页（以本次勾选结果为准）</label><br />`,
    `<label class="inline"><input type="checkbox" data-action="set-allow-replace" data-testid="allow-replace" ${state.allowReplace ? 'checked' : ''} ${state.mode === 'replace-page' ? 'disabled' : ''} /> 合并时允许替换同名但地址不同的书签（默认关闭）</label>`,
    '</fieldset>',
    `<div class="chips" data-testid="diff-summary" data-add="${summary.add}" data-replace="${summary.replace}" data-ignore="${summary.ignore}" data-keep="${summary.keep}" data-remove="${summary.remove}">`,
    `<span class="chip status-add" data-testid="summary-add">新增 ${summary.add}</span>`,
    `<span class="chip status-replace" data-testid="summary-replace">替换 ${summary.replace}</span>`,
    `<span class="chip status-ignore" data-testid="summary-ignore">忽略 ${summary.ignore}</span>`,
    `<span class="chip status-keep" data-testid="summary-keep">保留 ${summary.keep}</span>`,
    `<span class="chip status-remove" data-testid="summary-remove">将移除 ${summary.remove}</span>`,
    '</div>',
    state.mode === 'replace-page' && plan.removed.length > 0
      ? `<p class="message info" data-testid="replace-warning">替换整个书签页将移除当前配置中的 ${plan.removed.length} 条书签；如需保留请改用合并模式。</p>`
      : '',
    '<details class="details" open>',
    `<summary>新增（${adds.length}）</summary>`,
    renderSiteTable(addRows, ['文件夹', '名称', 'URL']),
    more(adds.length),
    '</details>',
    '<details class="details" open>',
    `<summary>替换（${replaces.length}）</summary>`,
    renderSiteTable(replaceRows, ['文件夹', '名称', '当前地址', '替换为']),
    more(replaces.length),
    '</details>',
    '<details class="details" open>',
    `<summary>忽略（${ignores.length}）</summary>`,
    renderSiteTable(ignoreRows, ['文件夹', '名称', 'URL', '原因']),
    more(ignores.length),
    '</details>',
    keeps.length > 0
      ? [
          '<details class="details">',
          `<summary>保留（${keeps.length}）</summary>`,
          renderSiteTable(keepRows, ['文件夹', '名称', 'URL']),
          more(keeps.length),
          '</details>',
        ].join('')
      : '',
    plan.removed.length > 0
      ? [
          '<details class="details" open>',
          `<summary>将移除（${plan.removed.length}）</summary>`,
          renderSiteTable(removeRows, ['文件夹', '名称', 'URL']),
          more(plan.removed.length),
          '</details>',
        ].join('')
      : '',
    '</section>',
  ].join('');
}

function renderBackupList(): string {
  const backups = state.server?.backups ?? [];
  if (backups.length === 0) return '<p class="muted" data-testid="backup-list">暂无备份记录。</p>';
  const items = backups.slice(0, 8).map((backup) => {
    const label =
      backup.label === 'manual' ? '手动备份' : backup.appliedAt ? '应用前自动备份' : '备份';
    const status = backup.restoredAt ? '已撤销' : backup.appliedAt ? '已应用' : '未应用';
    return `<li data-testid="backup-item" data-backup-id="${esc(backup.id)}">${esc(backup.id)} · ${esc(label)} · ${esc(formatTime(backup.createdAt))} · ${status}</li>`;
  });
  return `<ul class="backup-list" data-testid="backup-list">${items.join('')}</ul>`;
}

function renderActionsSection(plan: ImportPlan | null): string {
  const enabled = canExport(plan);
  const hasAppliedBackup = (state.server?.backups ?? []).some(
    (backup) => backup.appliedAt !== null && backup.restoredAt === null
  );
  const message = state.message
    ? `<p class="message ${esc(state.message.kind)}" data-testid="message">${esc(state.message.text)}</p>`
    : '';
  return [
    '<section class="section" data-testid="actions-section">',
    '<h2>6. 备份、导出与应用</h2>',
    '<div class="actions">',
    `<button type="button" data-action="backup" data-testid="backup-button" ${state.busy || !state.server?.configDirRel ? 'disabled' : ''}>备份当前配置</button>`,
    `<button type="button" class="primary" data-action="download-yaml" data-testid="download-yaml" ${enabled ? '' : 'disabled'}>下载 bookmarks.yml</button>`,
    `<button type="button" class="primary" data-action="download-package" data-testid="download-package" ${enabled ? '' : 'disabled'}>下载配置包 .zip</button>`,
    `<button type="button" class="primary" data-action="apply" data-testid="apply-button" ${enabled ? '' : 'disabled'}>应用到本地配置</button>`,
    `<button type="button" class="danger" data-action="undo" data-testid="undo-button" ${state.busy || !hasAppliedBackup ? 'disabled' : ''}>撤销上次应用</button>`,
    `<button type="button" data-action="reset-choices" data-testid="reset-choices" ${state.parsed ? '' : 'disabled'}>重置选择</button>`,
    '</div>',
    message,
    '<h3>备份记录</h3>',
    renderBackupList(),
    '<p class="muted">应用前会自动备份到 dev/bookmark-import-backups/（已忽略，不进入版本库）。应用或解压配置包后，在仓库根目录运行 npm run build 构建站点；发布需另行触发。</p>',
    '</section>',
  ].join('');
}

function render(): void {
  const app = document.getElementById('app');
  if (!app) return;
  if (!state.loaded) {
    app.innerHTML = '<p class="muted">正在读取本地配置状态…</p>';
    return;
  }
  const plan = computePlan();
  const sections = [
    renderHeader(),
    renderFileSection(),
    plan ? renderParsedSection(plan) : '',
    plan && state.parsed && state.parsed.normalized.valid > 0 && state.limitIssues.length === 0
      ? renderFoldersSection()
      : '',
    plan && state.parsed && state.parsed.normalized.valid > 0 && state.limitIssues.length === 0
      ? renderDuplicatesSection(plan)
      : '',
    plan && state.parsed && state.parsed.normalized.valid > 0 && state.limitIssues.length === 0
      ? renderDiffSection(plan)
      : '',
    renderActionsSection(plan),
  ];
  app.innerHTML = sections.join('');
  app.dataset.ready = 'true';
  document
    .querySelectorAll<HTMLInputElement>('input[data-indeterminate="true"]')
    .forEach((input) => {
      input.indeterminate = true;
    });
}

function onClick(event: Event): void {
  const target = (event.target as HTMLElement | null)?.closest?.(
    '[data-action]'
  ) as HTMLElement | null;
  if (!target || target.tagName === 'INPUT') return;
  const action = target.dataset.action;
  const plan = computePlan();
  if (action === 'cancel-parse') {
    cancelParsing();
    return;
  }
  if (action === 'reset-file') {
    parseToken += 1;
    resetParsed(false);
    state.message = null;
    render();
    return;
  }
  if (action === 'select-all-folders') {
    selectAllFolders(true);
    return;
  }
  if (action === 'select-no-folders') {
    selectAllFolders(false);
    return;
  }
  if (action === 'reset-choices') {
    resetChoices();
    return;
  }
  if (action === 'backup') {
    void backupCurrent();
    return;
  }
  if (action === 'undo') {
    if (!state.busy) void undoLast();
    return;
  }
  if (!plan || !canExport(plan)) return;
  if (action === 'download-yaml') void downloadYaml(plan);
  else if (action === 'download-package') void downloadPackage(plan);
  else if (action === 'apply') void applyPlan(plan);
}

function onChange(event: Event): void {
  const target = event.target as HTMLInputElement | null;
  if (!target) return;
  if (target.id === 'file-input') {
    const file = target.files?.[0];
    if (file) void handleFile(file);
    return;
  }
  const action = target.dataset.action;
  if (action === 'toggle-folder') {
    toggleFolder(target.dataset.folderId || '', target.checked);
    return;
  }
  if (action === 'duplicate-choice') {
    const url = target.dataset.url || '';
    state.duplicateChoices[url] = target.value;
    render();
    return;
  }
  if (action === 'set-mode') {
    state.mode = target.value === 'replace-page' ? 'replace-page' : 'merge';
    render();
    return;
  }
  if (action === 'set-allow-replace') {
    state.allowReplace = target.checked;
    render();
  }
}

function installListeners(): void {
  const app = document.getElementById('app');
  if (!app) return;
  app.addEventListener('click', onClick);
  app.addEventListener('change', onChange);
  app.addEventListener('dragover', (event) => {
    event.preventDefault();
    const zone = (event.target as HTMLElement | null)?.closest?.('[data-drop-zone]');
    if (zone) zone.classList.add('dragover');
  });
  app.addEventListener('dragleave', (event) => {
    const zone = (event.target as HTMLElement | null)?.closest?.('[data-drop-zone]');
    if (zone) zone.classList.remove('dragover');
  });
  app.addEventListener('drop', (event) => {
    event.preventDefault();
    const zone = (event.target as HTMLElement | null)?.closest?.('[data-drop-zone]');
    if (zone) zone.classList.remove('dragover');
    const file = (event as DragEvent).dataTransfer?.files?.[0];
    if (file) void handleFile(file);
  });
}

async function init(): Promise<void> {
  installListeners();
  render();
  try {
    await refreshState();
  } catch (error) {
    state.message = { kind: 'error', text: `无法连接本地服务：${getErrorMessage(error)}` };
  }
  state.loaded = true;
  render();
}

void init();
