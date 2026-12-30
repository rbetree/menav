const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('快照刷新 fixture：隔离被 mock 外站 DNS，真实保留地址仍被生产校验阻断', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const logFile = path.join(
    os.tmpdir(),
    `menav-refresh-fixture-${process.pid}-${Date.now()}.jsonl`
  );
  const fixture = path.join(repoRoot, 'workers', 'test', 'fixtures', 'external-refresh.cjs');
  const register = path.join(repoRoot, 'scripts', 'register-ts.cjs');
  const syncArticles = path.join(repoRoot, 'scripts', 'sync-articles.ts');
  const script = `
    const dns = require('node:dns').promises;
    dns.lookup = async () => [{ address: '198.18.0.107', family: 4 }];
    require(${JSON.stringify(fixture)});
    require(${JSON.stringify(register)});
    const { assertSafeToFetch, fetchWithRedirects } = require(${JSON.stringify(syncArticles)});
    (async () => {
      for (const host of ['api.github.com', 'raw.githubusercontent.com', 'github.com']) {
        const records = await dns.lookup(host, { all: true, verbatim: true });
        if (!Array.isArray(records) || records.length !== 1 || records[0].address !== '93.184.216.34') {
          throw new Error('fixture DNS 未隔离 ' + host + ': ' + JSON.stringify(records));
        }
      }
      const fetched = await fetchWithRedirects('https://api.github.com/repos/a/one', {
        timeoutMs: 1000,
        maxRedirects: 3,
        headers: {},
        maxBytes: 1024,
      });
      const data = JSON.parse(fetched.text);
      if (data.stargazers_count !== 42) throw new Error('fixture fetch mock 未命中 api.github.com');
      for (const check of [
        () => assertSafeToFetch('https://unmocked.example.org/', 1000),
        () =>
          fetchWithRedirects('https://unmocked.example.org/', {
            timeoutMs: 1000,
            maxRedirects: 1,
            headers: {},
            maxBytes: 1024,
          }),
      ]) {
        let blocked = false;
        try {
          await check();
        } catch (error) {
          blocked = /内网|保留/.test(String(error && error.message));
        }
        if (!blocked) throw new Error('真实私网 DNS 未被生产安全校验阻断');
      }
      process.exit(0);
    })().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: repoRoot,
    env: { ...process.env, MENAV_REFRESH_TEST_LOG: logFile },
    encoding: 'utf8',
  });
  fs.rmSync(logFile, { force: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
