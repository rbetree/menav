import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackend, BOOKMARK_HTML } from './helpers.mjs';

const wiredBindings = {
  CF_ACCOUNT_ID: 'test-account',
  CF_PAGES_PROJECT: 'menav-test',
  CF_API_TOKEN: 'test-api-token',
  BUILD_TOKEN: 'test-build-token',
};

function cloudflareMock() {
  const deployments = [];
  const snapshots = new Map();
  let canonical;
  let failDeploy = false;
  return {
    deployments,
    snapshots,
    setDeployFailure(value) {
      failDeploy = value;
    },
    succeed(id) {
      const deployment = deployments.find((item) => item.id === id);
      deployment.latest_stage = { name: 'deploy', status: 'success' };
      canonical = deployment;
    },
    async fetch(request) {
      const url = new URL(request.url);
      if (url.hostname === 'api.cloudflare.com') {
        assert.equal(request.headers.get('authorization'), 'Bearer test-api-token');
        let result;
        if (request.method === 'POST') {
          if (failDeploy) return Response.json({ success: false }, { status: 403 });
          const form = await request.formData();
          const id = 'deployment-' + (deployments.length + 1);
          result = {
            id,
            url: `https://${id}.menav-test.pages.dev`,
            environment: 'production',
            deployment_trigger: { metadata: { commit_message: form.get('commit_message') } },
            latest_stage: { name: 'build', status: 'active' },
          };
          deployments.push(result);
        } else if (/\/deployments\//.test(url.pathname)) {
          const deployment = deployments.find((item) => url.pathname.endsWith('/' + item.id));
          result = deployment;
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

test('一键回滚恢复历史快照并先备份当前内容', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  await app.request('POST', '/api/seed', {
    settings: { site: JSON.stringify({ title: '第一版' }) },
    pages: [{ id: 'v1', label: '第一版' }],
  });
  await app.request('POST', '/api/seed?reset=1', {
    settings: { site: JSON.stringify({ title: '第二版' }) },
    pages: [{ id: 'v2', label: '第二版' }],
  });

  const history = await app.request('GET', '/api/history');
  assert.equal(history.status, 200);
  assert.equal(history.data.length, 1);
  assert.equal(history.data[0].reason, 'seed-replace');
  const saved = await app.request('GET', `/api/history/${history.data[0].id}`);
  assert.equal(saved.status, 200);
  assert.equal(saved.data.pages[0].id, 'v1');

  const rollback = await app.request('POST', `/api/history/${history.data[0].id}/rollback`, {});
  assert.equal(rollback.status, 200, JSON.stringify(rollback.data));
  assert.equal(rollback.data.ok, true);
  // 本地未配置发布服务：内容已恢复，公开站未更新需明确告知。
  assert.equal(rollback.data.publish.wired, false);

  const state = await app.request('GET', '/api/state');
  assert.equal(state.data[0].id, 'v1');
  // 恢复作为一次新编辑提交，revision 前进而不是回退到快照版本。
  assert.equal(state.headers.get('etag'), '"3"');
  const settings = await app.request('GET', '/api/settings');
  assert.equal(JSON.parse(settings.data.site).title, '第一版');

  const after = await app.request('GET', '/api/history');
  assert.equal(after.data[0].reason, 'rollback-backup');
});

test('回滚不存在的历史快照返回 404', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  const rollback = await app.request('POST', '/api/history/999/rollback', {});
  assert.equal(rollback.status, 404);
});

test('快照损坏或内容无效时回滚不改当前内容、不新增备份', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  await app.request('POST', '/api/seed', { pages: [{ id: 'v1', label: '第一版' }] });
  await app.request('POST', '/api/seed?reset=1', { pages: [{ id: 'v2', label: '第二版' }] });
  const history = await app.request('GET', '/api/history');
  const id = history.data[0].id;
  const db = await app.db();
  await db
    .prepare('UPDATE history_chunks SET data = ? WHERE history_id = ?')
    .bind('{bad', id)
    .run();
  const broken = await app.request('POST', `/api/history/${id}/rollback`, {});
  assert.equal(broken.status, 500);
  assert.match(broken.data.detail, /历史快照数据损坏/);
  assert.equal((await app.request('GET', '/api/state')).data[0].id, 'v2');
  let after = await app.request('GET', '/api/history');
  assert.equal(after.data.length, 1);
  assert.equal(after.data[0].reason, 'seed-replace');

  await db
    .prepare('UPDATE history_chunks SET data = ? WHERE history_id = ?')
    .bind(JSON.stringify({ pages: [] }), id)
    .run();
  const invalid = await app.request('POST', `/api/history/${id}/rollback`, {});
  assert.equal(invalid.status, 400);
  assert.equal((await app.request('GET', '/api/state')).data[0].id, 'v2');
  after = await app.request('GET', '/api/history');
  assert.equal(after.data.length, 1);
  assert.equal(after.data[0].reason, 'seed-replace');
});

test('历史快照保留最近 5 份并清理旧分片', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  await app.request('POST', '/api/seed', { pages: [{ id: 'p0', label: '0' }] });
  for (let index = 1; index <= 7; index += 1) {
    const result = await app.request('POST', '/api/seed?reset=1', {
      pages: [{ id: `p${index}`, label: String(index) }],
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
  }
  const history = await app.request('GET', '/api/history');
  assert.equal(history.data.length, 5);
  assert.ok(history.data.every((item) => item.reason === 'seed-replace'));
  const ids = history.data.map((item) => item.id);
  assert.deepEqual(
    ids,
    ids.slice().sort((a, b) => b - a)
  );
  const db = await app.db();
  const rows = await db.prepare('SELECT COUNT(*) AS n FROM content_history').first();
  assert.equal(rows.n, 5);
  const orphanChunks = await db
    .prepare(
      'SELECT COUNT(*) AS n FROM history_chunks WHERE history_id NOT IN (SELECT id FROM content_history)'
    )
    .first();
  assert.equal(orphanChunks.n, 0);
  const pruned = await app.request('GET', `/api/history/${ids.at(-1) - 1}`);
  assert.equal(pruned.status, 404);
});

test('历史快照按字节分块并能完整取回大中文内容', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  await app.request('POST', '/api/seed', { pages: [{ id: 'v1', label: '第一版' }] });
  const bigText = '中文'.repeat(300_000);
  const db = await app.db();
  await db
    .prepare("INSERT INTO settings (key, value) VALUES ('site', ?)")
    .bind(JSON.stringify({ description: bigText }))
    .run();
  await app.request('POST', '/api/seed?reset=1', { pages: [{ id: 'v2', label: '第二版' }] });
  const history = await app.request('GET', '/api/history');
  const id = history.data[0].id;
  const chunks = await db
    .prepare('SELECT COUNT(*) AS n FROM history_chunks WHERE history_id = ?')
    .bind(id)
    .first();
  assert.ok(chunks.n >= 2);
  const saved = await app.request('GET', `/api/history/${id}`);
  assert.equal(saved.status, 200);
  assert.equal(JSON.parse(saved.data.settings.site).description, bigText);
});

test('历史写入失败时阻止替换并清理孤立记录', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  await app.request('POST', '/api/seed', { pages: [{ id: 'v1', label: '第一版' }] });
  const db = await app.db();
  await db.prepare('DROP TABLE history_chunks').run();
  const result = await app.request('POST', '/api/seed?reset=1', {
    pages: [{ id: 'v2', label: '第二版' }],
  });
  assert.equal(result.status, 500);
  const state = await app.request('GET', '/api/state');
  assert.equal(state.data[0].id, 'v1');
  const rows = await db.prepare('SELECT COUNT(*) AS n FROM content_history').first();
  assert.equal(rows.n, 0);
});

test('书签替换已有书签页前保存历史快照', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  const first = await app.request('POST', '/api/bookmarks', { html: BOOKMARK_HTML });
  assert.equal(first.status, 201);
  assert.deepEqual((await app.request('GET', '/api/history')).data, []);
  const second = await app.request('POST', '/api/bookmarks', { html: BOOKMARK_HTML });
  assert.equal(second.status, 201);
  const history = await app.request('GET', '/api/history');
  assert.equal(history.data.length, 1);
  assert.equal(history.data[0].reason, 'bookmarks-replace');
});

test('回滚触发发布并在部署产物核对通过后推进 published_revision', async (t) => {
  const cf = cloudflareMock();
  const app = await createBackend({
    bindings: wiredBindings,
    outboundService: (request) => cf.fetch(request),
  });
  t.after(() => app.dispose());
  await app.request('POST', '/api/seed', { pages: [{ id: 'v1', label: '第一版' }] });
  await app.request('POST', '/api/seed?reset=1', { pages: [{ id: 'v2', label: '第二版' }] });
  const history = await app.request('GET', '/api/history');
  const target = history.data[0].id;
  const rollback = await app.request('POST', `/api/history/${target}/rollback`, {});
  assert.equal(rollback.status, 200, JSON.stringify(rollback.data));
  assert.equal(rollback.data.publish.ok, true);
  assert.equal(rollback.data.publish.queued, true);
  assert.equal(cf.deployments.length, 1);

  const deployment = cf.deployments[0];
  const snapshot = await app.request(
    'GET',
    '/build/snapshot?url=' + encodeURIComponent(deployment.url),
    undefined,
    { authorization: 'Bearer test-build-token' }
  );
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
  assert.equal(snapshot.data.pages[0].id, 'v1');
  assert.equal(snapshot.data.revision, 3);
  cf.snapshots.set(deployment.id, snapshot.data);
  cf.succeed(deployment.id);
  const status = await app.request('GET', '/api/publish-status');
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.revision, 3);
  assert.equal(status.data.publishedRevision, 3);
  assert.equal(status.data.pending, false);
  assert.equal(status.data.job.status, 'published');
});

test('回滚后发布触发失败仍返回已恢复，公开站待重新发布', async (t) => {
  const cf = cloudflareMock();
  const app = await createBackend({
    bindings: wiredBindings,
    outboundService: (request) => cf.fetch(request),
  });
  t.after(() => app.dispose());
  await app.request('POST', '/api/seed', { pages: [{ id: 'v1', label: '第一版' }] });
  await app.request('POST', '/api/seed?reset=1', { pages: [{ id: 'v2', label: '第二版' }] });
  const history = await app.request('GET', '/api/history');
  cf.setDeployFailure(true);
  const rollback = await app.request('POST', `/api/history/${history.data[0].id}/rollback`, {});
  assert.equal(rollback.status, 200, JSON.stringify(rollback.data));
  assert.equal(rollback.data.ok, true);
  assert.equal(rollback.data.publish.ok, false);
  assert.equal(rollback.data.publish.wired, true);
  assert.match(rollback.data.publish.error, /Pages API/);
  assert.equal((await app.request('GET', '/api/state')).data[0].id, 'v1');
  const after = await app.request('GET', '/api/history');
  assert.equal(after.data[0].reason, 'rollback-backup');
});
