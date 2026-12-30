import type { Env } from './types';
import { ApiError } from './errors';

export interface Deployment {
  id: string;
  url: string;
  environment: string;
  is_skipped?: boolean;
  deployment_trigger?: { metadata?: { commit_message?: string } };
  /** Pages API 偶尔不返回阶段信息，调用方需按可重试错误处理。 */
  latest_stage?: { name: string; status: string };
}

export interface PagesResultInfo {
  page?: number;
  per_page?: number;
  count?: number;
  total_count?: number;
  total_pages?: number;
}

export interface PagesApiResponse<T> {
  result: T;
  resultInfo?: PagesResultInfo;
}

export class PagesApiError extends ApiError {
  constructor(
    public definitive: boolean,
    detail: string
  ) {
    super(502, detail, 'pages_api_error');
  }
}

async function pagesRequest<T>(
  env: Env,
  suffix = '',
  body?: FormData
): Promise<PagesApiResponse<T>> {
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/pages/projects/${encodeURIComponent(env.CF_PAGES_PROJECT)}`;
  let response: Response;
  try {
    response = await fetch(base + suffix, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` },
      body,
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new PagesApiError(false, 'Pages API 暂时无法连接，发布状态将在下次检查时恢复');
  }
  let json: { success?: boolean; result?: T; result_info?: PagesResultInfo };
  try {
    json = await response.json();
  } catch {
    throw new PagesApiError(false, 'Pages API 返回无效响应');
  }
  if (!response.ok || json.success !== true || !json.result) {
    // 408/429 属限流或超时,应可重试,不能把发布任务永久判为失败。
    const retryable = response.status === 408 || response.status === 429;
    throw new PagesApiError(
      !retryable && response.status >= 400 && response.status < 500,
      `Pages API 请求失败（HTTP ${response.status}）`
    );
  }
  return { result: json.result, resultInfo: json.result_info };
}

/** API 地址固定，凭证只在 Worker 内使用，不进入快照或构建日志。 */
export async function pagesApi<T>(env: Env, suffix = '', body?: FormData): Promise<T> {
  return (await pagesRequest<T>(env, suffix, body)).result;
}

/** 需要分页元数据的列表查询使用；保留 result_info 让调用方判断是否还有后页。 */
export async function pagesApiWithMeta<T>(
  env: Env,
  suffix = '',
  body?: FormData
): Promise<PagesApiResponse<T>> {
  return pagesRequest<T>(env, suffix, body);
}
