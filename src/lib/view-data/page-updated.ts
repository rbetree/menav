import { formatDate } from './view-utils.ts';

type PageUpdatedMeta = {
  updatedAt?: unknown;
  updatedAtSource?: unknown;
};

type PageUpdatedView = {
  label: string;
  fullTime: string;
  iso: string;
  sourceLabel: string;
};

const SOURCE_LABELS: Record<string, string> = {
  git: 'Git 提交记录',
  mtime: '文件修改时间',
  D1: '云端快照',
};

function buildPageUpdatedView(meta: PageUpdatedMeta | null | undefined): PageUpdatedView | null {
  if (!meta || meta.updatedAt === undefined || meta.updatedAt === null) return null;

  const raw = String(meta.updatedAt).trim();
  if (!raw) return null;

  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;

  const sourceRaw = meta.updatedAtSource == null ? '' : String(meta.updatedAtSource).trim();
  return {
    label: `更新于 ${date.getMonth() + 1} 月 ${date.getDate()} 日`,
    fullTime: formatDate(date, 'YYYY-MM-DD HH:mm'),
    iso: date.toISOString(),
    sourceLabel: SOURCE_LABELS[sourceRaw] || sourceRaw,
  };
}

export { buildPageUpdatedView };
export type { PageUpdatedMeta, PageUpdatedView };
