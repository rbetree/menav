import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackend } from './helpers.mjs';

const bindings = {
  CF_ACCOUNT_ID: 'test-account',
  CF_PAGES_PROJECT: 'menav-test',
  CF_API_TOKEN: 'test-api-token',
  BUILD_TOKEN: 'test-build-token',
};

function cloudflare() {
  const deployments = [];
  const snapshots = new Map();
  let canonical;
  return {
    deployments,
    snapshots,
    loseNextResponse: false,
    networkDropNext: false,
    rejectNext: false,
    deploymentStatus: null,
    hideStage: false,
    paginateSize: null,
    omitResultInfo: false,
    failDeploymentPage: null,
    deploymentPageRequests: [],
    succeed(id) {
      const d = deployments.find((d) => d.id === id);
      d.latest_stage = { name: 'deploy', status: 'success' };
      canonical = d;
    },
    fail(id) {
      deployments.find((d) => d.id === id).latest_stage = { name: 'build', status: 'failure' };
    },
    rollbackTo(id) {
      canonical = deployments.find((d) => d.id === id);
    },
    async fetch(request) {
      const url = new URL(request.url);
      if (url.hostname === 'api.cloudflare.com') {
        assert.equal(request.headers.get('authorization'), 'Bearer test-api-token');
        let result;
        if (request.method === 'POST') {
          if (this.rejectNext) {
            this.rejectNext = false;
            return Response.json({ success: false }, { status: 403 });
          }
          const form = await request.formData();
          const id = 'deployment-' + (deployments.length + 1);
          result = {
            id,
            url: `https://${id}.menav-test.pages.dev`,
            environment: 'production',
            deployment_trigger: {
              type: 'ad_hoc',
              metadata: {
                branch: 'main',
                commit_hash: '5649a45c77b9f06095fce4734e91c65429780023',
                // Git 项目会覆盖请求里的 commit_message，恢复逻辑不得依赖它。
                commit_message: 'Merge pull request #114 from rbetree/docs/community-standards',
                commit_dirty: false,
              },
            },
            latest_stage: { name: 'build', status: 'active' },
          };
          deployments.push(result);
          if (this.networkDropNext) {
            this.networkDropNext = false;
            throw new Error('network connection lost');
          }
          if (this.loseNextResponse) {
            this.loseNextResponse = false;
            return Response.json({ success: false }, { status: 502 });
          }
        } else if (url.pathname.endsWith('/deployments')) {
          const page = Number(url.searchParams.get('page') || '1');
          this.deploymentPageRequests.push(page);
          if (this.failDeploymentPage && this.failDeploymentPage.page === page) {
            if (this.failDeploymentPage.throw) throw new Error('deployments page network fail');
            return Response.json({ success: false }, { status: this.failDeploymentPage.status });
          }
          if (this.paginateSize) {
            const total = deployments.length;
            const totalPages = Math.max(1, Math.ceil(total / this.paginateSize));
            const start = (page - 1) * this.paginateSize;
            const pageResult = deployments.slice(start, start + this.paginateSize);
            if (this.omitResultInfo) return Response.json({ success: true, result: pageResult });
            return Response.json({
              success: true,
              result: pageResult,
              result_info: {
                page,
                per_page: this.paginateSize,
                count: pageResult.length,
                total_count: total,
                total_pages: totalPages,
              },
            });
          }
          result = deployments.toReversed();
        } else if (/\/deployments\//.test(url.pathname)) {
          if (this.deploymentStatus)
            return Response.json({ success: false }, { status: this.deploymentStatus });
          const deployment = deployments.find((d) => url.pathname.endsWith('/' + d.id));
          result =
            this.hideStage && deployment ? { ...deployment, latest_stage: undefined } : deployment;
        } else result = { canonical_deployment: canonical };
        return Response.json({ success: true, result });
      }
      const id = url.hostname.split('.')[0];
      if (url.pathname === '/menav-build.json' && snapshots.has(id)) {
        const snapshot = snapshots.get(id);
        return Response.json({
          publicationId: snapshot.publicationId,
          revision: snapshot.revision,
        });
      }
      return new Response('not found', { status: 404 });
    },
  };
}

test('仅真实部署成功才推进已发布版本，构建期间的新编辑仍待发布', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '第一版' });
  const results = await Promise.all([
    app.request('POST', '/api/rebuild'),
    app.request('POST', '/api/rebuild'),
  ]);
  assert.ok(
    results.every((r) => r.status === 200),
    JSON.stringify(results.map((r) => r.data))
  );
  assert.equal(cf.deployments.length, 1);
  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.publishedRevision, 0);
  assert.equal(status.data.job.status, 'building');
  const deploy = cf.deployments[0];
  const denied = await app.request('GET', '/build/snapshot?url=' + encodeURIComponent(deploy.url));
  assert.equal(denied.status, 403);
  const snapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(deploy.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  assert.equal(snapshot.data.pages[0].label, '第一版');
  cf.snapshots.set(deploy.id, snapshot.data);
  await app.request('POST', '/api/pages', { label: '第二版' });
  const frozen = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(deploy.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(frozen.data.pages.length, 1);
  cf.succeed(deploy.id);
  const published = await app.request('GET', '/api/publish-status');
  assert.equal(published.data.publishedRevision, 1);
  assert.equal(published.data.revision, 2);
  assert.equal(published.data.pending, true);
  const next = await app.request('POST', '/api/rebuild');
  assert.equal(next.status, 200);
  assert.equal(cf.deployments.length, 2);
});

test('内容未变时普通发布不创建构建，force=1 强制重建', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '第一版' });
  assert.equal((await app.request('POST', '/api/rebuild')).status, 200);
  const deploy = cf.deployments[0];
  const snapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(deploy.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  cf.snapshots.set(deploy.id, snapshot.data);
  cf.succeed(deploy.id);
  const published = await app.request('GET', '/api/publish-status');
  assert.equal(published.data.publishedRevision, 1);
  assert.equal(published.data.pending, false);

  const noop = await app.request('POST', '/api/rebuild');
  assert.equal(noop.status, 200);
  assert.equal(noop.data.queued, false);
  assert.equal(cf.deployments.length, 1);

  const forced = await app.request('POST', '/api/rebuild?force=1');
  assert.equal(forced.status, 200);
  assert.equal(forced.data.queued, true);
  assert.equal(cf.deployments.length, 2);
  assert.equal((await app.request('GET', '/api/publish-status')).data.pending, true);
});

test('Pages 已受理但响应丢失时构建端可恢复同一快照，不重复触发', async (t) => {
  const cf = cloudflare();
  cf.loseNextResponse = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '可恢复' });
  const dispatch = await app.request('POST', '/api/rebuild');
  assert.equal(dispatch.status, 502);
  assert.equal(cf.deployments.length, 1);
  const retry = await app.request('POST', '/api/rebuild');
  assert.equal(retry.status, 200);
  assert.equal(cf.deployments.length, 1);
  const snapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(cf.deployments[0].url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  assert.equal(snapshot.data.pages[0].label, '可恢复');
  assert.equal((await app.request('GET', '/api/publish-status')).data.job.status, 'building');
});

test('API 明确拒绝和产物版本不匹配均保留待发布内容', async (t) => {
  const cf = cloudflare();
  cf.rejectNext = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '版本检查' });
  assert.equal((await app.request('POST', '/api/rebuild')).status, 502);
  assert.equal((await app.request('GET', '/api/publish-status')).data.job.status, 'failed');
  assert.equal((await app.request('POST', '/api/rebuild')).status, 200);
  cf.snapshots.set(cf.deployments[0].id, { publicationId: 'wrong', revision: 1 });
  cf.succeed(cf.deployments[0].id);
  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.publishedRevision, 0);
  assert.equal(status.data.pending, true);
  assert.equal(status.data.job.status, 'failed');
});

test('部署失败保留未发布版本并可重试，未接线不会假报成功', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '待发布' });
  await app.request('POST', '/api/rebuild');
  assert.equal(cf.deployments.length, 1);
  cf.fail(cf.deployments[0].id);
  const failed = await app.request('GET', '/api/publish-status');
  assert.equal(failed.data.job.status, 'failed');
  assert.equal(failed.data.publishedRevision, 0);
  await app.request('POST', '/api/rebuild');
  assert.equal(cf.deployments.length, 2);
  const local = await createBackend();
  t.after(() => local.dispose());
  await local.request('POST', '/api/pages', { label: '本地' });
  const unwired = await local.request('POST', '/api/rebuild');
  assert.equal(unwired.status, 501);
  assert.equal((await local.request('GET', '/api/publish-status')).data.pending, true);
});

test('已关联部署遇到 Pages API 明确错误时释放发布槽并可重试', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '明确失败' });
  assert.equal((await app.request('POST', '/api/rebuild')).status, 200);
  for (const status of [404, 403]) {
    cf.deploymentStatus = status;
    const result = await app.request('GET', '/api/publish-status');
    assert.equal(result.status, 200);
    assert.equal(result.data.job.status, 'failed');
    assert.match(result.data.job.error, new RegExp(String(status)));
    assert.equal(result.data.reconcileError, undefined);
    cf.deploymentStatus = null;
    const retry = await app.request('POST', '/api/rebuild');
    assert.equal(retry.status, 200);
    assert.equal(retry.data.queued, true);
  }
  assert.equal(cf.deployments.length, 3);
});

test('Pages 未返回 latest_stage 时给出可重试错误，不产生 500', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '缺少阶段' });
  await app.request('POST', '/api/rebuild');
  cf.hideStage = true;
  const result = await app.request('GET', '/api/publish-status');
  assert.equal(result.status, 200);
  assert.equal(result.data.job.status, 'building');
  assert.match(result.data.reconcileError, /阶段信息/);
});

test('发布任务超过总时长后失败，覆盖 building 状态', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '超时' });
  await app.request('POST', '/api/rebuild');
  const db = await app.db();
  await db
    .prepare('UPDATE publication SET created_at = ? WHERE id = 1')
    .bind(new Date(Date.now() - 31 * 60_000).toISOString())
    .run();
  const result = await app.request('GET', '/api/publish-status');
  assert.equal(result.status, 200);
  assert.equal(result.data.job.status, 'failed');
  assert.match(result.data.job.error, /30 分钟/);
  assert.equal((await app.request('POST', '/api/rebuild')).status, 200);
  assert.equal(cf.deployments.length, 2);
});

async function freezeSnapshot(app, cf, deployment) {
  const snapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(deployment.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  cf.snapshots.set(deployment.id, snapshot.data);
}

test('Pages 控制台回滚后核对按 canonical 部署修正已发布版本', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '第一版' });
  await app.request('POST', '/api/rebuild');
  const first = cf.deployments[0];
  await freezeSnapshot(app, cf, first);
  cf.succeed(first.id);
  let status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.publishedRevision, 1);
  assert.equal(status.data.pending, false);

  await app.request('POST', '/api/pages', { label: '第二版' });
  await app.request('POST', '/api/rebuild');
  const second = cf.deployments[1];
  await freezeSnapshot(app, cf, second);
  cf.succeed(second.id);
  status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.publishedRevision, 2);
  assert.equal(status.data.pending, false);

  cf.rollbackTo(first.id);
  status = await app.request('GET', '/api/publish-status');
  assert.equal(status.status, 200);
  assert.equal(status.data.publishedRevision, 1);
  assert.equal(status.data.revision, 2);
  assert.equal(status.data.pending, true);
  assert.equal(status.data.job.status, 'published');
});

test('强制重建后回滚到同 revision 旧部署仍提示待发布', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '第一版' });
  await app.request('POST', '/api/rebuild');
  const first = cf.deployments[0];
  await freezeSnapshot(app, cf, first);
  cf.succeed(first.id);
  let status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.publishedRevision, 1);
  assert.equal(status.data.pending, false);

  const forced = await app.request('POST', '/api/rebuild?force=1');
  assert.equal(forced.status, 200);
  assert.equal(forced.data.queued, true);
  const second = cf.deployments[1];
  await freezeSnapshot(app, cf, second);
  cf.succeed(second.id);
  status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.publishedRevision, 1);
  assert.equal(status.data.pending, false);

  cf.rollbackTo(first.id);
  status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.publishedRevision, 1);
  assert.equal(status.data.pending, true);
});

test('Pages 受理后连接中断且 Git 覆盖提交信息，构建回调按部署 URL 恢复', async (t) => {
  const cf = cloudflare();
  cf.networkDropNext = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '连接中断' });
  const dispatch = await app.request('POST', '/api/rebuild');
  assert.equal(dispatch.status, 502);
  assert.equal(cf.deployments.length, 1);
  assert.notEqual(
    cf.deployments[0].deployment_trigger.metadata.commit_message,
    'MeNav snapshot ' + cf.deployments[0].id
  );

  const deployment = cf.deployments[0];
  const snapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(deployment.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  assert.equal(snapshot.data.pages[0].label, '连接中断');

  const retry = await app.request('POST', '/api/rebuild');
  assert.equal(retry.status, 200);
  assert.equal(retry.data.queued, false);
  assert.equal(cf.deployments.length, 1);
  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.job.deploymentId, deployment.id);
  assert.equal(status.data.job.status, 'building');
});

test('响应成功但部署关联未落库时，构建回调仍按部署 URL 恢复', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '落库失败' });
  assert.equal((await app.request('POST', '/api/rebuild')).status, 200);
  const deployment = cf.deployments[0];
  const db = await app.db();
  await db
    .prepare(
      "UPDATE publication SET deployment_id = NULL, deployment_url = NULL, status = 'dispatching', error = ?, updated_at = ? WHERE id = 1"
    )
    .bind('请求结果尚未确认，正在核对 Pages 构建任务', new Date().toISOString())
    .run();

  const snapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(deployment.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  assert.equal(snapshot.data.pages[0].label, '落库失败');
  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.job.deploymentId, deployment.id);
  assert.equal(status.data.job.status, 'building');
});

test('响应丢失且构建已完成时按产物 publicationId 恢复并推进已发布版本', async (t) => {
  const cf = cloudflare();
  cf.loseNextResponse = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '产物恢复' });
  const dispatch = await app.request('POST', '/api/rebuild');
  assert.equal(dispatch.status, 502);
  assert.equal(cf.deployments.length, 1);
  const deployment = cf.deployments[0];
  const db = await app.db();
  const job = await db.prepare('SELECT job_id FROM publication WHERE id = 1').first();
  cf.snapshots.set(deployment.id, { publicationId: job.job_id, revision: 1 });
  cf.succeed(deployment.id);
  await db
    .prepare('UPDATE publication SET created_at = ? WHERE id = 1')
    .bind(new Date(Date.now() - 60_000).toISOString())
    .run();

  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.publishedRevision, 1);
  assert.equal(status.data.pending, false);
  assert.equal(status.data.job.status, 'published');
  assert.equal(status.data.job.deploymentId, deployment.id);
  assert.equal(cf.deployments.length, 1);
});

test('恢复不会按时间或部分匹配误认其他部署', async (t) => {
  const cf = cloudflare();
  cf.deployments.push({
    id: 'deployment-other',
    url: 'https://deployment-other.menav-test.pages.dev',
    environment: 'production',
    deployment_trigger: {
      type: 'ad_hoc',
      metadata: {
        branch: 'main',
        commit_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        commit_message: 'Merge other change',
        commit_dirty: false,
      },
    },
    latest_stage: { name: 'deploy', status: 'success' },
    is_skipped: false,
  });
  cf.loseNextResponse = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '不误认' });
  const dispatch = await app.request('POST', '/api/rebuild');
  assert.equal(dispatch.status, 502);
  assert.equal(cf.deployments.length, 2);
  const db = await app.db();
  const job = await db.prepare('SELECT job_id FROM publication WHERE id = 1').first();
  // publicationId 相同但 revision 不匹配，仍不得关联。
  cf.snapshots.set('deployment-other', { publicationId: job.job_id, revision: 999 });
  await db
    .prepare('UPDATE publication SET created_at = ? WHERE id = 1')
    .bind(new Date(Date.now() - 60_000).toISOString())
    .run();

  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.status, 200);
  assert.equal(status.data.publishedRevision, 0);
  assert.equal(status.data.job.status, 'dispatching');
  assert.equal(status.data.job.deploymentId, null);
  assert.equal(cf.deployments.length, 2);
});

function addUnmatchedDeployment(cf, id) {
  cf.deployments.push({
    id,
    url: `https://${id}.menav-test.pages.dev`,
    environment: 'production',
    deployment_trigger: {
      type: 'ad_hoc',
      metadata: {
        branch: 'main',
        commit_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        commit_message: 'Merge unrelated change',
        commit_dirty: false,
      },
    },
    latest_stage: { name: 'deploy', status: 'success' },
    is_skipped: false,
  });
}

test('恢复按分页查找首无匹配而后有及最后页', async (t) => {
  const cf = cloudflare();
  cf.paginateSize = 1;
  addUnmatchedDeployment(cf, 'deployment-first');
  addUnmatchedDeployment(cf, 'deployment-second');
  cf.loseNextResponse = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '最后页恢复' });
  const dispatch = await app.request('POST', '/api/rebuild');
  assert.equal(dispatch.status, 502);
  assert.equal(cf.deployments.length, 3);
  const target = cf.deployments.at(-1);

  const snapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(target.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  assert.equal(snapshot.data.pages[0].label, '最后页恢复');
  assert.deepEqual(cf.deploymentPageRequests, [1, 2, 3]);
  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.job.deploymentId, target.id);
  assert.equal(status.data.job.status, 'building');
});

test('无回调恢复按分页产物 publicationId 与 revision 匹配后页部署', async (t) => {
  const cf = cloudflare();
  cf.paginateSize = 1;
  addUnmatchedDeployment(cf, 'deployment-old');
  cf.loseNextResponse = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '分页产物匹配' });
  assert.equal((await app.request('POST', '/api/rebuild')).status, 502);
  assert.equal(cf.deployments.length, 2);
  const target = cf.deployments.at(-1);
  const db = await app.db();
  const job = await db.prepare('SELECT job_id FROM publication WHERE id = 1').first();
  cf.snapshots.set(target.id, { publicationId: job.job_id, revision: 1 });
  cf.succeed(target.id);
  await db
    .prepare('UPDATE publication SET created_at = ? WHERE id = 1')
    .bind(new Date(Date.now() - 60_000).toISOString())
    .run();

  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.publishedRevision, 1);
  assert.equal(status.data.job.status, 'published');
  assert.equal(status.data.job.deploymentId, target.id);
  assert.deepEqual(cf.deploymentPageRequests, [1, 2]);
});

test('分页元数据缺失时满页继续翻页并找到目标部署', async (t) => {
  const cf = cloudflare();
  cf.paginateSize = 25;
  cf.omitResultInfo = true;
  for (let index = 0; index < 25; index += 1) {
    addUnmatchedDeployment(cf, `deployment-old-${index}`);
  }
  cf.loseNextResponse = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '缺元数据恢复' });
  assert.equal((await app.request('POST', '/api/rebuild')).status, 502);
  assert.equal(cf.deployments.length, 26);
  const target = cf.deployments.at(-1);

  const snapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(target.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  assert.equal(snapshot.data.pages[0].label, '缺元数据恢复');
  assert.deepEqual(cf.deploymentPageRequests, [1, 2]);
});

test('分页请求超时、限流或失败时保持待确认并可在下次续查', async (t) => {
  const cf = cloudflare();
  cf.paginateSize = 1;
  addUnmatchedDeployment(cf, 'deployment-old');
  cf.loseNextResponse = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '分页失败可续查' });
  assert.equal((await app.request('POST', '/api/rebuild')).status, 502);
  const target = cf.deployments.at(-1);
  const db = await app.db();
  for (const failure of [{ throw: true }, { status: 429 }, { status: 500 }]) {
    cf.failDeploymentPage = { page: 2, ...failure };
    const attempt = await app.request(
      'GET',
      '/build/snapshot?url=' + encodeURIComponent(target.url),
      undefined,
      { authorization: 'Bearer test-build-token' }
    );
    assert.equal(attempt.status, 502);
    const job = await db
      .prepare('SELECT status, deployment_id FROM publication WHERE id = 1')
      .first();
    assert.equal(job.status, 'dispatching');
    assert.equal(job.deployment_id, null);
  }
  cf.failDeploymentPage = null;
  const recovered = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(target.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
  assert.equal(recovered.data.pages[0].label, '分页失败可续查');
  assert.equal(cf.deployments.length, 2);
  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.data.job.deploymentId, target.id);
  assert.equal(status.data.job.status, 'building');
});

test('无回调恢复完成扫描各页均不匹配时不误关联也不提前失败', async (t) => {
  const cf = cloudflare();
  cf.paginateSize = 1;
  addUnmatchedDeployment(cf, 'deployment-a');
  addUnmatchedDeployment(cf, 'deployment-b');
  cf.loseNextResponse = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '各页不匹配' });
  assert.equal((await app.request('POST', '/api/rebuild')).status, 502);
  assert.equal(cf.deployments.length, 3);
  const db = await app.db();
  await db
    .prepare('UPDATE publication SET created_at = ? WHERE id = 1')
    .bind(new Date(Date.now() - 60_000).toISOString())
    .run();
  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.status, 200);
  assert.equal(status.data.reconcileError, undefined);
  assert.equal(status.data.publishedRevision, 0);
  assert.equal(status.data.job.status, 'dispatching');
  assert.equal(status.data.job.deploymentId, null);
  assert.deepEqual(cf.deploymentPageRequests, [1, 2, 3]);
});

test('无回调恢复分页超出预算时保持待确认而不按未找到失败', async (t) => {
  const cf = cloudflare();
  cf.paginateSize = 1;
  for (let index = 0; index < 5; index += 1) {
    addUnmatchedDeployment(cf, `deployment-old-${index}`);
  }
  cf.loseNextResponse = true;
  const app = await createBackend({ bindings, outboundService: (req) => cf.fetch(req) });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '分页预算' });
  assert.equal((await app.request('POST', '/api/rebuild')).status, 502);
  assert.equal(cf.deployments.length, 6);
  const db = await app.db();
  await db
    .prepare('UPDATE publication SET created_at = ? WHERE id = 1')
    .bind(new Date(Date.now() - 360_000).toISOString())
    .run();
  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.status, 200);
  assert.match(status.data.reconcileError, /分页尚未查询完整/);
  assert.equal(status.data.publishedRevision, 0);
  assert.equal(status.data.job.status, 'dispatching');
  assert.notEqual(status.data.job.status, 'failed');
  assert.equal(status.data.job.deploymentId, null);
  assert.deepEqual(cf.deploymentPageRequests, [1, 2, 3, 4]);
});
