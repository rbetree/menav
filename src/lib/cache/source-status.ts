import { normalizeUrlKey } from '../site-data/sites.ts';

export type SourceResult = 'success' | 'failed' | 'skipped';

export type SourceStatus = {
  name: string;
  url: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  result: SourceResult;
};

export type SourceNotice = {
  name: string;
  url: string;
  lastSuccessAt: string | null;
};

export type SourceCacheWriteDecision = 'update' | 'status-only' | 'skip';

const SOURCE_RESULTS = new Set<SourceResult>(['success', 'failed', 'skipped']);
const TOKEN_PATTERN =
  /\b(authorization|bearer|token|access_token|api_key|apikey|key|secret|password)\b\s*[:=]?\s*([^\s,;]+)/gi;

function normalizeIsoTime(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return new Date(time).toISOString();
}

function normalizeSourceResult(value: unknown): SourceResult | null {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SOURCE_RESULTS.has(text as SourceResult) ? (text as SourceResult) : null;
}

function normalizeSourceStatus(value: unknown, fallbackAttemptAt?: unknown): SourceStatus | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const url = typeof record.url === 'string' ? record.url.trim() : '';
  const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : url;
  const result = normalizeSourceResult(record.result ?? record.status);
  if (!name || !result) return null;

  const lastAttemptAt = normalizeIsoTime(
    record.lastAttemptAt ?? record.fetchedAt ?? fallbackAttemptAt
  );
  const lastSuccessAt =
    normalizeIsoTime(record.lastSuccessAt) ?? (result === 'success' ? lastAttemptAt : null);

  return { name, url, lastSuccessAt, lastAttemptAt, result };
}

function normalizeSourceStatuses(value: unknown, fallbackAttemptAt?: unknown): SourceStatus[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => normalizeSourceStatus(item, fallbackAttemptAt))
    .filter((item): item is SourceStatus => Boolean(item));
}

function buildSourceStatus(input: {
  name?: unknown;
  url?: unknown;
  previous?: SourceStatus | null;
  result: SourceResult;
  attemptedAt?: unknown;
}): SourceStatus {
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : url;
  const attemptedAt = normalizeIsoTime(input.attemptedAt) ?? new Date().toISOString();
  return {
    name,
    url,
    lastSuccessAt:
      input.result === 'success' ? attemptedAt : (input.previous?.lastSuccessAt ?? null),
    lastAttemptAt: attemptedAt,
    result: input.result,
  };
}

function toSourceNotice(status: SourceStatus): SourceNotice {
  return { name: status.name, url: status.url, lastSuccessAt: status.lastSuccessAt };
}

function isAllowedSource(status: SourceStatus, allowedUrls?: Set<string> | null): boolean {
  if (!allowedUrls) return true;
  return allowedUrls.has(normalizeUrlKey(status.url));
}

function collectStaleSources(
  sources: SourceStatus[],
  allowedUrls?: Set<string> | null
): SourceNotice[] {
  return sources
    .filter((source) => source.result !== 'success' && Boolean(source.lastSuccessAt))
    .filter((source) => isAllowedSource(source, allowedUrls))
    .map(toSourceNotice);
}

function collectFailedSources(
  sources: SourceStatus[],
  allowedUrls?: Set<string> | null
): SourceNotice[] {
  return sources
    .filter((source) => source.result !== 'success' && !source.lastSuccessAt)
    .filter((source) => isAllowedSource(source, allowedUrls))
    .map(toSourceNotice);
}

function mergeSourceStatuses(
  freshSources: SourceStatus[],
  baselineSources: SourceStatus[]
): SourceStatus[] {
  const baselineByKey = new Map(
    baselineSources.map((source) => [normalizeUrlKey(source.url), source])
  );
  return freshSources.map((source) => {
    if (source.result === 'success' || source.lastSuccessAt) return source;
    const baseline = baselineByKey.get(normalizeUrlKey(source.url));
    if (!baseline?.lastSuccessAt) return source;
    return { ...source, lastSuccessAt: baseline.lastSuccessAt };
  });
}

// 全部失败且已有旧缓存时只更新来源状态，不改写已保留的数据。
function decideSourceCacheWrite(
  totalSources: number,
  successSources: number,
  hasPrevious: boolean
): SourceCacheWriteDecision {
  if (totalSources === 0 || successSources > 0) return 'update';
  return hasPrevious ? 'status-only' : 'skip';
}

function sanitizeDiagnosticUrl(input: unknown): string {
  const raw = typeof input === 'string' ? input.trim() : input ? String(input) : '';
  if (!raw) return '';
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return raw.replace(/[?#].*$/, '');
  }
}

function sanitizeDiagnosticError(input: unknown): string {
  const text = input instanceof Error ? input.message : String(input ?? '');
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => sanitizeDiagnosticUrl(match))
    .replace(TOKEN_PATTERN, (_match, key: string) => `${key}=[redacted]`)
    .slice(0, 300);
}

function formatSourceDate(iso: string | null): string {
  if (!iso) return '';
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  return new Date(time).toISOString().slice(0, 10);
}

function formatSourceNoticeList(sources: SourceNotice[]): string {
  return sources
    .map((source) => {
      const name = source.name || source.url;
      const date = formatSourceDate(source.lastSuccessAt);
      return date ? `${name}（${date}）` : name;
    })
    .filter(Boolean)
    .join('、');
}

export {
  buildSourceStatus,
  collectFailedSources,
  collectStaleSources,
  decideSourceCacheWrite,
  formatSourceDate,
  formatSourceNoticeList,
  mergeSourceStatuses,
  normalizeSourceStatus,
  normalizeSourceStatuses,
  sanitizeDiagnosticError,
  sanitizeDiagnosticUrl,
};
