const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runSetup, parseSetupArgs } = require('../scripts/backend-setup.ts');
const { tempRepo } = require('./helpers/backend-tools.ts');

const repoRoot = path.resolve(__dirname, '..');

function wranglerRoot() {
  const root = tempRepo();
  const template = fs.readFileSync(
    path.join(repoRoot, 'workers', 'wrangler.example.jsonc'),
    'utf8'
  );
  fs.writeFileSync(path.join(root, 'workers', 'wrangler.jsonc'), template, 'utf8');
  return root;
}

function captureLogger() {
  const lines = [];
  const push = (level) => (message, meta) =>
    lines.push(`${level}:${message}${meta ? ' ' + JSON.stringify(meta) : ''}`);
  return {
    lines,
    logger: { info: push('info'), warn: push('warn'), error: push('error'), ok: push('ok') },
  };
}

function mockCloudflare(options = {}) {
  let workerExists = options.workerExists !== false;
  const state = {
    d1: [],
    pages: new Map(),
    apps: [],
    policies: [],
    tokens: [],
    secrets: [],
    patches: [],
  };
  const calls = [];
  const result = (value, status = 200) =>
    Response.json({ success: true, result: value }, { status });
  const fail = (status, message = 'api error') =>
    Response.json({ success: false, errors: [{ message }] }, { status });
  async function fetchMock(input, init = {}) {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.cloudflare.com');
    const pathName = url.pathname.replace('/client/v4', '');
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: pathName, body, authorization: init.headers?.Authorization });

    if (method === 'GET' && pathName === '/accounts/acct/d1/database') return result(state.d1);
    if (method === 'POST' && pathName === '/accounts/acct/d1/database') {
      const database = {
        uuid: '11111111-1111-1111-1111-111111111111',
        name: body.name,
      };
      state.d1.push(database);
      return result(database);
    }
    if (pathName === '/accounts/acct/pages/projects' && method === 'POST') {
      state.pages.set(body.name, { name: body.name, ...body });
      return result({ name: body.name });
    }
    if (pathName === '/accounts/acct/pages/projects/menav') {
      if (method === 'GET') {
        const project = state.pages.get('menav');
        return project ? result(project) : fail(404, 'project not found');
      }
      if (method === 'POST') {
        state.pages.set(body.name, { name: body.name, ...body });
        return result({ name: body.name });
      }
      if (method === 'PATCH') {
        state.patches.push(body);
        state.pages.set('menav', { ...(state.pages.get('menav') || {}), ...body });
        return result({ name: 'menav' });
      }
    }
    if (method === 'GET' && pathName === '/accounts/acct/workers/subdomain') {
      return result({ subdomain: 'mysub' });
    }
    if (method === 'PUT' && /^\/accounts\/acct\/workers\/scripts\/[^/]+\/secrets$/.test(pathName)) {
      if (!workerExists) return fail(404, 'script not found');
      state.secrets.push(body);
      return result({ name: body.name });
    }
    if (pathName === '/accounts/acct/access/apps' && method === 'GET') return result(state.apps);
    if (pathName === '/accounts/acct/access/apps' && method === 'POST') {
      const app = {
        id: `app-${state.apps.length + 1}`,
        aud: `aud-${state.apps.length + 1}`,
        ...body,
      };
      state.apps.push(app);
      return result(app);
    }
    if (/^\/accounts\/acct\/access\/apps\/[^/]+$/.test(pathName) && method === 'PUT') {
      const id = pathName.split('/').pop();
      const app = state.apps.find((item) => item.id === id);
      Object.assign(app, body);
      return result(app);
    }
    const policyMatch = pathName.match(
      /^\/accounts\/acct\/access\/apps\/([^/]+)\/policies(?:\/([^/]+))?$/
    );
    if (policyMatch) {
      const appId = policyMatch[1];
      const policyId = policyMatch[2];
      if (method === 'GET') {
        return result(state.policies.filter((item) => item.appId === appId));
      }
      if (method === 'POST') {
        const policy = { id: `policy-${state.policies.length + 1}`, appId, ...body };
        state.policies.push(policy);
        return result(policy);
      }
      if (method === 'PUT') {
        const policy = state.policies.find((item) => item.id === policyId);
        Object.assign(policy, body);
        return result(policy);
      }
    }
    if (pathName === '/accounts/acct/access/service_tokens') {
      if (method === 'GET') {
        return result(
          state.tokens.map((item) => ({
            id: item.id,
            name: item.name,
            client_id: item.client_id,
          }))
        );
      }
      if (method === 'POST') {
        const token = {
          id: `token-${state.tokens.length + 1}`,
          name: body.name,
          client_id: `client-${state.tokens.length + 1}`,
          client_secret: `secret-${state.tokens.length + 1}`,
        };
        state.tokens.push(token);
        return result(token);
      }
    }
    if (/^\/accounts\/acct\/access\/service_tokens\/[^/]+$/.test(pathName) && method === 'DELETE') {
      const id = pathName.split('/').pop();
      state.tokens = state.tokens.filter((item) => item.id !== id);
      return result({ id });
    }
    return fail(404, `unhandled ${method} ${pathName}`);
  }
  return {
    state,
    calls,
    fetchMock,
    setWorkerExists(value) {
      workerExists = value;
    },
  };
}

const baseOptions = {
  accountId: 'acct',
  teamDomain: 'https://team.cloudflareaccess.com/',
  adminEmail: 'admin@example.com',
  workerName: 'menav-backend',
  dbName: 'menav-db',
  pagesProject: 'menav',
  githubRepo: 'rbetree/menav',
  dryRun: false,
};

test('backend:setup 参数解析与 dry-run 不发请求不读凭证', async () => {
  assert.equal(parseSetupArgs(['--worker-subdomain=abc']).options.workerSubdomain, 'abc');
  assert.equal(parseSetupArgs(['--admin-email=a@b.com']).options.adminEmail, 'a@b.com');
  assert.deepEqual(parseSetupArgs(['--wat']).unknown, ['--wat']);
  assert.deepEqual(parseSetupArgs(['--account-id']).unknown, ['--account-id']);
  const root = tempRepo();
  let calls = 0;
  const code = await runSetup({ ...baseOptions, dryRun: true }, root, {
    env: {},
    fetchImpl: async () => {
      calls += 1;
      throw new Error('不应发起请求');
    },
    promptToken: async () => {
      throw new Error('dry-run 不应读取凭证');
    },
    logger: { info() {}, warn() {}, error() {}, ok() {} },
  });
  assert.equal(code, 0);
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(path.join(root, 'workers', 'wrangler.jsonc')), false);
});

test('backend:setup 创建资源、回填配置并双写同一 BUILD_TOKEN，重复运行复用并轮换', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const capture = captureLogger();
  const env = { CLOUDFLARE_API_TOKEN: 'env-secret-token' };
  const buildToken1 = Buffer.alloc(32, 0xab).toString('hex');
  const code = await runSetup(baseOptions, root, {
    env,
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0xab),
    logger: capture.logger,
  });
  assert.equal(code, 0);
  assert.equal(cf.state.d1.length, 1);
  assert.ok(cf.state.pages.has('menav'));
  assert.deepEqual(cf.state.pages.get('menav').source, {
    type: 'github',
    config: {
      owner: 'rbetree',
      repo_name: 'menav',
      production_branch: 'main',
      deployments_enabled: false,
      production_deployments_enabled: false,
      preview_deployment_setting: 'none',
      pr_comments_enabled: false,
    },
  });
  assert.equal(cf.state.apps.length, 1);
  assert.equal(cf.state.apps[0].domain, 'menav-backend.mysub.workers.dev');
  assert.deepEqual(cf.state.policies.map((item) => item.decision).sort(), [
    'allow',
    'non_identity',
  ]);
  assert.equal(cf.state.tokens.length, 1);
  assert.equal(cf.state.secrets.length, 1);
  assert.equal(cf.state.secrets[0].text, buildToken1);
  const envVars = cf.state.patches[0].deployment_configs.production.env_vars;
  assert.equal(envVars.MENAV_BUILD_TOKEN.value, buildToken1);
  assert.equal(envVars.MENAV_BACKEND_URL.value, 'https://menav-backend.mysub.workers.dev');
  assert.equal(envVars.CF_ACCESS_CLIENT_ID.value, 'client-1');
  assert.equal(envVars.CF_ACCESS_CLIENT_SECRET.value, 'secret-1');
  assert.equal(envVars.NODE_VERSION.value, '24');
  assert.ok(cf.calls.every((call) => call.authorization === 'Bearer env-secret-token'));

  const wrangler = fs.readFileSync(path.join(root, 'workers', 'wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /11111111-1111-1111-1111-111111111111/);
  assert.match(wrangler, /https:\/\/team\.cloudflareaccess\.com/);
  assert.match(wrangler, /aud-1/);
  assert.match(wrangler, /"CF_ACCOUNT_ID": "acct"/);
  assert.match(wrangler, /"CF_PAGES_PROJECT": "menav"/);
  const printed = capture.lines.join('\n');
  for (const secret of ['env-secret-token', buildToken1, 'secret-1']) {
    assert.doesNotMatch(wrangler, new RegExp(secret));
    assert.doesNotMatch(printed, new RegExp(secret));
  }
  const nonAuthBodies = cf.calls
    .filter((call) => call.body)
    .map((call) => JSON.stringify(call.body))
    .join('\n');
  assert.doesNotMatch(nonAuthBodies, /env-secret-token/);

  capture.lines.length = 0;
  const buildToken2 = Buffer.alloc(32, 0xcd).toString('hex');
  const rerun = await runSetup(baseOptions, root, {
    env,
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0xcd),
    logger: capture.logger,
  });
  assert.equal(rerun, 0);
  assert.equal(cf.state.d1.length, 1);
  assert.equal(cf.state.apps.length, 1);
  assert.equal(cf.state.policies.length, 2);
  assert.equal(cf.state.tokens.length, 1);
  assert.equal(cf.state.secrets.length, 2);
  assert.equal(cf.state.secrets[1].text, buildToken2);
  const latestVars = cf.state.patches.at(-1).deployment_configs.production.env_vars;
  assert.equal(latestVars.MENAV_BUILD_TOKEN.value, buildToken2);
  assert.equal(latestVars.CF_ACCESS_CLIENT_ID.value, 'client-2');
  assert.equal(latestVars.CF_ACCESS_CLIENT_SECRET.value, 'secret-2');
});

test('backend:setup 自定义 Worker/D1 名称会同步写入 wrangler 配置', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const code = await runSetup(
    { ...baseOptions, workerName: 'custom-worker', dbName: 'custom-db' },
    root,
    {
      env: { CLOUDFLARE_API_TOKEN: 'env-secret-token' },
      fetchImpl: cf.fetchMock,
      randomBytes: () => Buffer.alloc(32, 0x21),
      logger: captureLogger().logger,
    }
  );
  assert.equal(code, 0, JSON.stringify(cf.state));
  assert.equal(cf.state.apps[0].domain, 'custom-worker.mysub.workers.dev');
  const wrangler = fs.readFileSync(path.join(root, 'workers', 'wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /"name": "custom-worker"/);
  assert.match(wrangler, /"database_name": "custom-db"/);
  assert.match(wrangler, /11111111-1111-1111-1111-111111111111/);
});

test('backend:setup Worker 尚未部署时先回填配置，不写 Pages 环境变量与 Service Token', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({ workerExists: false });
  const capture = captureLogger();
  const code = await runSetup(baseOptions, root, {
    env: { CLOUDFLARE_API_TOKEN: 'env-secret-token' },
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0xef),
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(cf.state.apps.length, 1);
  assert.equal(cf.state.policies.length, 2);
  assert.equal(cf.state.tokens.length, 0);
  assert.equal(cf.state.patches.length, 0);
  const wrangler = fs.readFileSync(path.join(root, 'workers', 'wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /11111111-1111-1111-1111-111111111111/);
  assert.match(wrangler, /aud-1/);
  assert.match(capture.lines.join('\n'), /重新运行 npm run backend:setup/);
});

test('backend:setup 未设置环境变量时使用交互隐藏输入读取 Token', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const code = await runSetup(baseOptions, root, {
    env: {},
    promptToken: async () => 'prompt-token',
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0x11),
    logger: { info() {}, warn() {}, error() {}, ok() {} },
  });
  assert.equal(code, 0);
  assert.ok(cf.calls.every((call) => call.authorization === 'Bearer prompt-token'));
});
