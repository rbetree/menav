import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackend } from './helpers.mjs';

const wiredBindings = {
  CF_ACCOUNT_ID: 'test-account',
  CF_PAGES_PROJECT: 'menav-test',
  CF_API_TOKEN: 'test-api-token',
  BUILD_TOKEN: 'test-build-token',
};

function cloudflare() {
  const deployments = [];
  let calls = 0;
  return {
    deployments,
    get calls() {
      return calls;
    },
    async fetch(request) {
      calls += 1;
      const url = new URL(request.url);
      assert.equal(url.hostname, 'api.cloudflare.com');
      if (request.method === 'POST') {
        const form = await request.formData();
        const id = 'deployment-' + (deployments.length + 1);
        const result = {
          id,
          url: `https://${id}.menav-test.pages.dev`,
          environment: 'production',
          deployment_trigger: { metadata: { commit_message: form.get('commit_message') } },
          latest_stage: { name: 'build', status: 'active' },
        };
        deployments.push(result);
        return Response.json({ success: true, result });
      }
      return Response.json({ success: true, result: { canonical_deployment: undefined } });
    },
  };
}

test('SCHEDULED_REBUILD 未开启时 scheduled 不发请求', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({
    bindings: { ...wiredBindings, SCHEDULED_REBUILD: '' },
    outboundService: (request) => cf.fetch(request),
  });
  t.after(() => app.dispose());
  assert.equal((await app.request('GET', '/api/state')).status, 200);
  await app.scheduled();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const state = await (await app.db())
    .prepare('SELECT build_nonce FROM content_state WHERE id = 1')
    .first();
  assert.equal(state.build_nonce, 0);
  assert.equal(cf.calls, 0);
  assert.equal(cf.deployments.length, 0);
});

test('SCHEDULED_REBUILD=1 且配置 cron 时强制创建发布任务', async (t) => {
  const cf = cloudflare();
  const app = await createBackend({
    bindings: { ...wiredBindings, SCHEDULED_REBUILD: '1' },
    outboundService: (request) => cf.fetch(request),
  });
  t.after(() => app.dispose());
  await app.request('POST', '/api/pages', { label: '定时页面' });
  await app.scheduled();
  for (let attempt = 0; attempt < 50 && cf.deployments.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(cf.deployments.length, 1);
  const db = await app.db();
  const state = await db
    .prepare('SELECT build_nonce, published_build_nonce FROM content_state WHERE id = 1')
    .first();
  assert.equal(state.build_nonce, 1);
  assert.equal(state.published_build_nonce, 0);
  const job = await db.prepare('SELECT status, revision FROM publication WHERE id = 1').first();
  assert.equal(job.status, 'building');
  assert.equal(job.revision, 1);
});
