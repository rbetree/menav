import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackend } from './helpers.mjs';

test('CSP 收紧为 self，静态资源支持 ETag 304，API 保持 no-store', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  const html = await app.request('GET', '/');
  assert.equal(html.status, 200);
  const csp = html.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  assert.ok(html.data.includes('<script src="./theme-init.js"></script>'));
  assert.doesNotMatch(html.data, /<script(?![^>]*\bsrc=)[^>]*>/);

  const script = await app.request('GET', '/theme-init.js');
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('cache-control'), 'private, max-age=300');
  const etag = script.headers.get('etag');
  assert.ok(etag);
  const notModified = await app.request('GET', '/theme-init.js', undefined, {
    'if-none-match': 'W/' + etag,
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get('cache-control'), 'private, max-age=300');
  const listed = await app.request('GET', '/theme-init.js', undefined, {
    'if-none-match': `"other", ${etag}`,
  });
  assert.equal(listed.status, 304);

  for (const path of ['/icons/fa6-solid.json', '/vendor/fontawesome/webfonts/fa-solid-900.woff2']) {
    const asset = await app.request('GET', path);
    assert.equal(asset.status, 200, path);
    assert.equal(asset.headers.get('cache-control'), 'private, max-age=300', path);
  }
  const api = await app.request('GET', '/api/history.json');
  assert.equal(api.status, 404);
  assert.equal(api.headers.get('cache-control'), 'no-store');
});

test('成功写操作记入审计，失败写操作不记，超过 500 条裁剪', async (t) => {
  const app = await createBackend();
  t.after(() => app.dispose());
  const first = await app.request('POST', '/api/pages', { label: '页面一' });
  assert.equal(first.status, 201);
  const db = await app.db();
  let rows = await db.prepare('SELECT actor, method, path FROM audit_log ORDER BY id').all();
  assert.deepEqual(rows.results, [{ actor: 'local-dev', method: 'POST', path: '/api/pages' }]);

  const invalid = await app.request('POST', '/api/pages', {});
  assert.equal(invalid.status, 400);
  const crossSite = await app.request(
    'POST',
    '/api/pages',
    { label: '跨站' },
    { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }
  );
  assert.equal(crossSite.status, 403);
  rows = await db.prepare('SELECT COUNT(*) AS n FROM audit_log').first();
  assert.equal(rows.n, 1);

  await db
    .prepare(
      `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 501)
        INSERT INTO audit_log (actor, method, path, created_at)
        SELECT 'old', 'POST', '/api/old', '2020-01-01T00:00:00.000Z' FROM seq`
    )
    .run();
  const second = await app.request('POST', '/api/pages', { label: '页面二' });
  assert.equal(second.status, 201);
  const count = await db.prepare('SELECT COUNT(*) AS n FROM audit_log').first();
  assert.equal(count.n, 500);
  const latest = await db
    .prepare('SELECT actor, method, path FROM audit_log ORDER BY id DESC LIMIT 1')
    .first();
  assert.deepEqual(latest, { actor: 'local-dev', method: 'POST', path: '/api/pages' });
});
