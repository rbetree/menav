import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from './types';
import { loadSnapshot } from './db/site-model';
import { ApiError } from './errors';
import { pagesApi, pagesApiWithMeta, PagesApiError, type Deployment } from './pages-api';
import { getPageIdIssue } from '../../src/lib/config/page-id';

type Job = {
  job_id: string;
  revision: number;
  build_nonce: number;
  status: 'dispatching' | 'building' | 'published' | 'failed';
  deployment_id: string | null;
  deployment_url: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

function isActive(job: Job): boolean {
  return job.status === 'dispatching' || job.status === 'building';
}

export function publicationWired(env: Env): boolean {
  return Boolean(env.CF_ACCOUNT_ID && env.CF_PAGES_PROJECT && env.CF_API_TOKEN && env.BUILD_TOKEN);
}

function marker(jobId: string): string {
  return 'MeNav snapshot ' + jobId;
}

async function currentJob(db: D1Database): Promise<Job | null> {
  return db.prepare('SELECT * FROM publication WHERE id = 1').first<Job>();
}

async function failJob(db: D1Database, job: Job, error: string): Promise<void> {
  await db
    .prepare(
      "UPDATE publication SET status = 'failed', error = ?, updated_at = ? WHERE id = 1 AND job_id = ? AND status IN ('dispatching', 'building')"
    )
    .bind(error, new Date().toISOString(), job.job_id)
    .run();
}

async function attachDeployment(db: D1Database, job: Job, deployment: Deployment): Promise<void> {
  if (deployment.environment !== 'production' || !deployment.id || !deployment.url) {
    await failJob(db, job, 'Pages 未返回有效的生产部署，请检查项目配置');
    throw new ApiError(502, 'Pages 未返回有效的生产部署');
  }
  await db
    .prepare(
      "UPDATE publication SET deployment_id = ?, deployment_url = ?, status = 'building', error = NULL, updated_at = ? WHERE id = 1 AND job_id = ? AND status = 'dispatching'"
    )
    .bind(deployment.id, deployment.url, new Date().toISOString(), job.job_id)
    .run();
}

function normalizeDeploymentUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

async function readBuildMarker(
  deploymentUrl: string
): Promise<{ publicationId?: string; revision?: number } | null> {
  try {
    const response = await fetch(new URL('/menav-build.json', deploymentUrl), {
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
    });
    if (!response.ok) return null;
    return (await response.json()) as { publicationId?: string; revision?: number };
  } catch {
    return null;
  }
}

const DEPLOYMENT_PAGE_SIZE = 25;
// 构建回调只需列表请求；marker 扫描还要逐个读取产物，单次调用必须限制请求总量。
const MAX_DEPLOYMENT_PAGES = 20;
const MAX_MARKER_SCAN_PAGES = 4;
const MAX_MARKER_FETCHES = 30;

function hasNextDeploymentPage(
  page: number,
  itemCount: number,
  info?: {
    per_page?: number;
    total_count?: number;
    total_pages?: number;
  }
): boolean {
  if (info?.total_pages != null) {
    const totalPages = Number(info.total_pages);
    if (Number.isFinite(totalPages) && totalPages >= 0) return page < totalPages;
  }
  if (info?.total_count != null && info?.per_page != null) {
    const totalCount = Number(info.total_count);
    const perPage = Number(info.per_page);
    if (Number.isFinite(totalCount) && Number.isFinite(perPage) && perPage > 0) {
      return page < Math.ceil(totalCount / perPage);
    }
  }
  // 元数据缺失时，满页可能仍有后页；短页或空页才视为结束。
  return itemCount === 0 ? false : itemCount >= DEPLOYMENT_PAGE_SIZE;
}

/**
 * 网络中断或落库失败可能发生在 Pages 已受理之后。构建回调携带当前部署 URL，
 * 直接按 URL 关联；其他情况只按产物 publicationId/revision 关联，避免按时间猜。
 * Git 项目会用仓库提交信息覆盖 commit_message，不能作为恢复依据。
 * 分页未查完或分页请求失败时抛可重试错误，不能当作部署不存在。
 */
async function recoverDeployment(
  db: D1Database,
  env: Env,
  job: Job,
  buildUrl?: string
): Promise<Deployment | null> {
  const expectedUrl = buildUrl ? normalizeDeploymentUrl(buildUrl) : null;
  const maxPages = buildUrl ? MAX_DEPLOYMENT_PAGES : MAX_MARKER_SCAN_PAGES;
  let markerFetches = 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const { result, resultInfo } = await pagesApiWithMeta<Deployment[]>(
      env,
      `/deployments?env=production&page=${page}&per_page=${DEPLOYMENT_PAGE_SIZE}`
    );
    const deployments = Array.isArray(result) ? result : [];
    let deployment: Deployment | undefined;
    if (expectedUrl) {
      deployment = deployments.find(
        (item) =>
          item.environment === 'production' &&
          typeof item.url === 'string' &&
          normalizeDeploymentUrl(item.url) === expectedUrl
      );
    } else {
      for (const item of deployments) {
        if (item.environment !== 'production' || typeof item.url !== 'string' || item.is_skipped)
          continue;
        if (markerFetches >= MAX_MARKER_FETCHES) {
          throw new PagesApiError(false, 'Pages 部署列表分页尚未查询完整，稍后继续核对');
        }
        markerFetches += 1;
        const buildMarker = await readBuildMarker(item.url);
        if (buildMarker?.publicationId === job.job_id && buildMarker.revision === job.revision) {
          deployment = item;
          break;
        }
      }
    }
    if (deployment) {
      await attachDeployment(db, job, deployment);
      return deployment;
    }
    const more = hasNextDeploymentPage(page, deployments.length, resultInfo);
    if (!more) break;
    if (deployments.length === 0) {
      throw new PagesApiError(false, 'Pages 部署列表分页结果不完整，稍后继续核对');
    }
    if (page >= maxPages) {
      throw new PagesApiError(false, 'Pages 部署列表分页尚未查询完整，稍后继续核对');
    }
  }
  if (!buildUrl && Date.now() - Date.parse(job.created_at) > 300_000) {
    await db
      .prepare(
        "UPDATE publication SET status = 'failed', error = ?, updated_at = ? WHERE id = 1 AND job_id = ? AND status = 'dispatching' AND deployment_id IS NULL"
      )
      .bind('未找到 Pages 构建任务，请重试发布', new Date().toISOString(), job.job_id)
      .run();
  }
  return null;
}

/** Pages 构建包含排队、抓取外部数据与 Astro 构建；超过总时长视为发布槽卡住。 */
const JOB_TIMEOUT_MS = 30 * 60_000;

/** 只有生产部署和构建产物中的版本标记都匹配，才推进 published_revision。 */
export async function reconcilePublication(db: D1Database, env: Env): Promise<void> {
  const job = await currentJob(db);
  if (!publicationWired(env)) return;
  if (!job || !isActive(job)) {
    // 无进行中任务时与 Pages 实际生产部署对齐：管理员在 Pages 控制台回滚后，
    // canonical deployment 的产物标记即公开站真实版本，据此修正
    // published_revision，避免后台显示与公开站不一致。核对失败不改状态。
    try {
      const project = await pagesApi<{ canonical_deployment?: Deployment }>(env);
      const canonical = project.canonical_deployment;
      if (!canonical?.url) return;
      const response = await fetch(new URL('/menav-build.json', canonical.url), {
        signal: AbortSignal.timeout(10_000),
        cache: 'no-store',
      });
      if (!response.ok) return;
      const marker = (await response.json()) as { revision?: unknown };
      if (typeof marker.revision !== 'number' || marker.revision < 0) return;
      // 产物标记不含构建序号；canonical 不是最近发布任务的部署时无法确认
      // 代码版本已对齐，清零 published_build_nonce 让后台保留待发布提示。
      const staleDeployment =
        typeof job?.deployment_id === 'string' &&
        typeof canonical.id === 'string' &&
        job.deployment_id !== canonical.id;
      await db
        .prepare(
          `UPDATE content_state
            SET published_revision = ?,
                published_build_nonce = CASE WHEN ? THEN 0 ELSE published_build_nonce END
            WHERE id = 1`
        )
        .bind(marker.revision, staleDeployment ? 1 : 0)
        .run();
    } catch {
      // Pages API 抖动时保留原状态，下次打开后台再核对。
    }
    return;
  }
  // 覆盖 dispatching 与 building：Pages API 持续失败时也必须释放发布槽。
  const startedAt = Date.parse(job.created_at);
  if (Number.isFinite(startedAt) && Date.now() - startedAt > JOB_TIMEOUT_MS) {
    await failJob(db, job, '发布任务超过 30 分钟仍未完成，请检查 Pages 构建日志后重试');
    return;
  }
  try {
    let deployment: Deployment | null;
    if (job.deployment_id) {
      deployment = await pagesApi<Deployment>(
        env,
        '/deployments/' + encodeURIComponent(job.deployment_id)
      );
    } else {
      // 让正在发送的 POST 先完成；构建端需要时仍可主动恢复。
      if (Date.now() - startedAt < 30_000) return;
      deployment = await recoverDeployment(db, env, job);
    }
    if (!deployment) return;
    const stage = deployment.latest_stage;
    if (!stage) throw new ApiError(502, 'Pages 部署状态缺少阶段信息；下次检查将重试');
    if (deployment.is_skipped || stage.status === 'failure' || stage.status === 'canceled') {
      await failJob(db, job, 'Pages 构建失败或已取消，请查看构建日志后重试');
      return;
    }
    if (stage.name !== 'deploy' || stage.status !== 'success') return;
    const project = await pagesApi<{ canonical_deployment?: Deployment }>(env);
    if (project.canonical_deployment?.id !== deployment.id) {
      await failJob(db, job, '该部署未成为当前生产版本，请检查 Pages 是否有其他发布任务');
      return;
    }
    let buildMarker: { publicationId?: string; revision?: number };
    try {
      const response = await fetch(new URL('/menav-build.json', deployment.url), {
        signal: AbortSignal.timeout(10_000),
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('marker');
      buildMarker = await response.json();
    } catch {
      throw new ApiError(502, 'Pages 已部署，暂时无法核对版本标记；下次检查将重试');
    }
    if (buildMarker.publicationId !== job.job_id || buildMarker.revision !== job.revision) {
      await failJob(db, job, '部署产物版本与快照不匹配，未标记为已发布');
      return;
    }
    await db.batch([
      db
        .prepare(
          "UPDATE content_state SET published_revision = MAX(published_revision, ?), published_build_nonce = MAX(published_build_nonce, ?) WHERE id = 1 AND EXISTS (SELECT 1 FROM publication WHERE job_id = ? AND status IN ('dispatching', 'building'))"
        )
        .bind(job.revision, job.build_nonce ?? 0, job.job_id),
      db
        .prepare(
          "UPDATE publication SET status = 'published', error = NULL, updated_at = ? WHERE id = 1 AND job_id = ? AND status IN ('dispatching', 'building')"
        )
        .bind(new Date().toISOString(), job.job_id),
    ]);
  } catch (error) {
    // 4xx（除限流/超时）不会自愈：明确失败，避免发布槽一直停在 building。
    if (error instanceof PagesApiError && error.definitive) {
      await failJob(
        db,
        job,
        '发布状态核对失败：' + error.message + '，请检查 Pages 项目配置与 CF_API_TOKEN 后重试'
      );
      return;
    }
    throw error;
  }
}

export async function publishStatus(db: D1Database, env: Env) {
  const [stateResult, jobResult] = await db.batch([
    db.prepare(
      'SELECT revision, published_revision, build_nonce, published_build_nonce FROM content_state WHERE id = 1'
    ),
    db.prepare('SELECT * FROM publication WHERE id = 1'),
  ]);
  const state = stateResult.results[0] as {
    revision: number;
    published_revision: number;
    build_nonce: number;
    published_build_nonce: number;
  };
  const job = jobResult.results[0] as Job | undefined;
  const pending =
    state.revision > state.published_revision || state.build_nonce > state.published_build_nonce;
  return {
    wired: publicationWired(env),
    revision: state.revision,
    publishedRevision: state.published_revision,
    pending,
    job: job
      ? {
          id: job.job_id,
          revision: job.revision,
          status: job.status,
          deploymentId: job.deployment_id,
          url: job.deployment_url,
          error: job.error,
          updatedAt: job.updated_at,
        }
      : null,
  };
}

/** 单个持久化发布槽串行构建；快照在申请该槽时冻结，编辑仍可继续。 */
export async function rebuildSnapshot(db: D1Database, env: Env, opts: { force?: boolean } = {}) {
  if (!publicationWired(env)) throw new NotWiredError();
  await reconcilePublication(db, env);
  const existing = await currentJob(db);
  if (existing && isActive(existing))
    return { ok: true, queued: false, ...(await publishStatus(db, env)) };
  // force:即使内容未变也递增构建序号,用于让新代码生效(代码 push 不改变 revision)。
  if (opts.force)
    await db.prepare('UPDATE content_state SET build_nonce = build_nonce + 1 WHERE id = 1').run();
  const snapshot = await loadSnapshot(db);
  for (const page of snapshot.pages) {
    const issue = getPageIdIssue(page.id);
    if (issue)
      throw new ApiError(
        409,
        `旧数据的页面标识 ${page.id} 无法构建：${issue}。请先导出备份，修正标识后重新导入。`,
        'invalid_page_id'
      );
  }
  const id = crypto.randomUUID();
  const data = JSON.stringify({ ...snapshot, publicationId: id });
  const bytes = new TextEncoder().encode(data);
  if (bytes.length > 8_000_000) throw new ApiError(413, '快照超过 8 MB，请缩减内嵌资源后重试');
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 700_000) {
    chunks.push(
      decoder.decode(bytes.slice(i, i + 700_000), { stream: i + 700_000 < bytes.length })
    );
  }
  const now = new Date().toISOString();
  const stateRow = await db
    .prepare('SELECT build_nonce FROM content_state WHERE id = 1')
    .first<{ build_nonce: number }>();
  const buildNonce = stateRow?.build_nonce ?? 0;
  const statements = [
    db
      .prepare(
        "INSERT INTO publication (id, job_id, revision, build_nonce, status, created_at, updated_at) SELECT 1, ?, ?, ?, 'dispatching', ?, ? FROM content_state WHERE id = 1 AND revision = ? AND build_nonce = ? AND (revision > published_revision OR build_nonce > published_build_nonce) ON CONFLICT(id) DO UPDATE SET job_id = excluded.job_id, revision = excluded.revision, build_nonce = excluded.build_nonce, status = 'dispatching', deployment_id = NULL, deployment_url = NULL, error = NULL, created_at = excluded.created_at, updated_at = excluded.updated_at WHERE publication.status IN ('published', 'failed')"
      )
      .bind(id, snapshot.revision, buildNonce, now, now, snapshot.revision, buildNonce),
    db
      .prepare(
        'DELETE FROM snapshot_chunks WHERE EXISTS (SELECT 1 FROM publication WHERE job_id = ?)'
      )
      .bind(id),
    ...chunks.map((chunk, index) =>
      db
        .prepare(
          'INSERT INTO snapshot_chunks (part, data) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM publication WHERE job_id = ?)'
        )
        .bind(index, chunk, id)
    ),
  ];
  const results = await db.batch(statements);
  if (!results[0].meta.changes)
    return { ok: true, queued: false, ...(await publishStatus(db, env)) };
  const job = (await currentJob(db))!;
  const form = new FormData();
  form.set('commit_message', marker(id));
  try {
    const deployment = await pagesApi<Deployment>(env, '/deployments', form);
    await attachDeployment(db, job, deployment);
  } catch (error) {
    if (error instanceof PagesApiError && error.definitive) await failJob(db, job, error.message);
    else
      await db
        .prepare(
          "UPDATE publication SET error = ?, updated_at = ? WHERE job_id = ? AND status = 'dispatching'"
        )
        .bind('请求结果尚未确认，正在核对 Pages 构建任务', new Date().toISOString(), id)
        .run();
    throw error;
  }
  return { ok: true, queued: true, ...(await publishStatus(db, env)) };
}

/** 构建身份只可读取与 CF_PAGES_URL 对应的不可变快照，无法操作管理 API。 */
export async function buildSnapshot(
  db: D1Database,
  env: Env,
  deploymentUrl: string
): Promise<string> {
  let job = await currentJob(db);
  if (!job || !isActive(job)) throw new ApiError(409, '当前没有待构建的快照');
  if (!job.deployment_id) {
    await recoverDeployment(db, env, job, deploymentUrl);
    job = (await currentJob(db))!;
  }
  if (job.deployment_url !== deploymentUrl || !isActive(job))
    throw new ApiError(409, '该构建不属于当前发布任务');
  const result = await db.batch([
    db.prepare('SELECT job_id FROM publication WHERE id = 1'),
    db.prepare('SELECT data FROM snapshot_chunks ORDER BY part'),
  ]);
  if ((result[0].results[0] as { job_id: string })?.job_id !== job.job_id)
    throw new ApiError(409, '发布任务已变化，请重新构建');
  return (result[1].results as { data: string }[]).map((row) => row.data).join('');
}

export class NotWiredError extends Error {
  constructor() {
    super('需要配置 Cloudflare 账号、Pages 项目、API Token 和构建读取 Token');
    this.name = 'NotWiredError';
  }
}
