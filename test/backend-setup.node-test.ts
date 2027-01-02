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

function wranglerTestRoot() {
  const root = wranglerRoot();
  const template = fs.readFileSync(
    path.join(repoRoot, 'workers', 'wrangler.test.example.jsonc'),
    'utf8'
  );
  fs.writeFileSync(path.join(root, 'workers', 'wrangler.test.jsonc'), template, 'utf8');
  return root;
}

function writeWranglerConfig(root, configName, mutate) {
  const target = path.join(root, 'workers', configName);
  const source =
    configName === 'wrangler.test.jsonc'
      ? path.join(repoRoot, 'workers', 'wrangler.test.example.jsonc')
      : path.join(repoRoot, 'workers', 'wrangler.example.jsonc');
  let text = fs.readFileSync(source, 'utf8');
  if (mutate) text = mutate(text);
  fs.writeFileSync(target, text, 'utf8');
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

const silentLogger = { info() {}, warn() {}, error() {}, ok() {} };

function stateFile(root) {
  return path.join(root, 'workers', '.menav-setup-state.json');
}

function readStateFile(root) {
  return JSON.parse(fs.readFileSync(stateFile(root), 'utf8'));
}

function writes(calls) {
  return calls.filter((call) => call.method !== 'GET');
}

function validPagesProject(overrides = {}) {
  return {
    name: 'menav',
    production_branch: 'main',
    build_config: { build_command: 'npm run build:snapshot', destination_dir: 'dist' },
    source: {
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
    },
    deployment_configs: {},
    ...overrides,
  };
}

function completePagesEnv(clientId = 'client-1') {
  return {
    production: {
      env_vars: {
        MENAV_BACKEND_URL: { type: 'plain_text', value: 'https://menav-backend.mysub.workers.dev' },
        MENAV_BUILD_TOKEN: { type: 'secret_text', value: '' },
        CF_ACCESS_CLIENT_ID: { type: 'plain_text', value: clientId },
        CF_ACCESS_CLIENT_SECRET: { type: 'secret_text', value: '' },
        NODE_VERSION: { type: 'plain_text', value: '24' },
      },
    },
  };
}

function ownedRecord(overrides = {}) {
  return {
    accountId: 'acct',
    configName: 'wrangler.jsonc',
    workerName: 'menav-backend',
    workerHost: 'menav-backend.mysub.workers.dev',
    dbName: 'menav-db',
    databaseUuid: '11111111-1111-1111-1111-000000000001',
    pagesProject: 'menav',
    githubRepo: 'rbetree/menav',
    adminEmail: 'admin@example.com',
    accessAppId: 'app-1',
    accessAppAud: 'aud-1',
    adminPolicyId: 'policy-1',
    serviceAuthPolicyId: 'policy-2',
    serviceTokenId: 'token-1',
    serviceTokenClientId: 'client-1',
    buildTokenFingerprint: 'a'.repeat(64),
    runtimeTokenFingerprint: 'b'.repeat(64),
    configured: true,
    updatedAt: '2026-12-31T00:00:00.000Z',
    ...overrides,
  };
}

function seedOwnedState(root, record = ownedRecord()) {
  fs.writeFileSync(
    stateFile(root),
    JSON.stringify({ version: 1, environments: { [record.configName]: record } }, null, 2) + '\n',
    'utf8'
  );
}

function mockCloudflare(options = {}) {
  const state = {
    d1: options.d1 ? options.d1.map((item) => ({ ...item })) : [],
    pages: new Map(),
    apps: options.apps ? options.apps.map((item) => ({ ...item })) : [],
    policies: options.policies ? options.policies.map((item) => ({ ...item })) : [],
    tokens: options.tokens ? options.tokens.map((item) => ({ ...item })) : [],
    secrets: [],
    patches: [],
    scripts: options.scripts ?? ['menav-backend'],
    subdomain: options.subdomain ?? 'mysub',
  };
  for (const project of options.pages ?? []) state.pages.set(project.name, project);
  const calls = [];
  let d1Counter = state.d1.length;
  let appCounter = state.apps.length;
  let policyCounter = state.policies.length;
  let tokenCounter = state.tokens.length;
  const pageSize = options.pageSize ?? 50;

  const result = (value, extra = {}) =>
    Response.json({ success: true, result: value, ...extra }, { status: 200 });
  const fail = (status, message = 'api error') =>
    Response.json({ success: false, errors: [{ message }] }, { status });

  function paginate(items, url) {
    const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'));
    const requested = Number(url.searchParams.get('per_page') ?? String(pageSize));
    const perPage = Math.max(1, Math.min(requested, pageSize));
    const totalPages = Math.max(1, Math.ceil(items.length / perPage));
    const start = (page - 1) * perPage;
    const slice = items.slice(start, start + perPage);
    return result(slice, {
      result_info: {
        page,
        per_page: perPage,
        count: slice.length,
        total_count: items.length,
        total_pages: totalPages,
      },
    });
  }

  function pagesProjectView(project) {
    if (!project) return project;
    const copy = JSON.parse(JSON.stringify(project));
    const envVars = copy.deployment_configs?.production?.env_vars;
    if (envVars) {
      for (const value of Object.values(envVars)) {
        // Cloudflare 不回传 secret_text 明文，只保留名称与类型。
        if (value && value.type === 'secret_text') value.value = '';
      }
    }
    if (options.canonicalDeployment && !copy.canonical_deployment) {
      copy.canonical_deployment = options.canonicalDeployment;
    }
    return copy;
  }

  async function handle(call) {
    const { method, path: pathName, url, body } = call;
    if (pathName === '/accounts/acct/d1/database' && method === 'GET') {
      return paginate(state.d1, url);
    }
    if (pathName === '/accounts/acct/d1/database' && method === 'POST') {
      d1Counter += 1;
      const database = {
        uuid: `11111111-1111-1111-1111-${String(d1Counter).padStart(12, '0')}`,
        name: body.name,
      };
      state.d1.push(database);
      return result(database);
    }
    if (pathName === '/accounts/acct/pages/projects' && method === 'POST') {
      const project = {
        name: body.name,
        production_branch: body.production_branch,
        build_config: body.build_config,
        source: body.source,
        deployment_configs: {},
      };
      state.pages.set(body.name, project);
      return result(pagesProjectView(project));
    }
    const pagesMatch = pathName.match(/^\/accounts\/acct\/pages\/projects\/([^/]+)$/);
    if (pagesMatch) {
      const name = decodeURIComponent(pagesMatch[1]);
      const project = state.pages.get(name);
      if (method === 'GET')
        return project ? result(pagesProjectView(project)) : fail(404, 'project not found');
      if (method === 'PATCH') {
        if (!project) return fail(404, 'project not found');
        state.patches.push(body);
        const envVars = body.deployment_configs?.production?.env_vars;
        if (envVars) {
          project.deployment_configs = {
            ...(project.deployment_configs ?? {}),
            production: {
              ...(project.deployment_configs?.production ?? {}),
              env_vars: envVars,
            },
          };
        }
        return result(pagesProjectView(project));
      }
    }
    if (pathName === '/accounts/acct/workers/subdomain' && method === 'GET') {
      return result({ subdomain: state.subdomain });
    }
    if (pathName === '/accounts/acct/workers/scripts' && method === 'GET') {
      return paginate(
        state.scripts.map((id) => ({ id })),
        url
      );
    }
    if (method === 'PUT' && /^\/accounts\/acct\/workers\/scripts\/[^/]+\/secrets$/.test(pathName)) {
      const scriptName = decodeURIComponent(pathName.split('/')[5]);
      if (!state.scripts.includes(scriptName)) return fail(404, 'script not found');
      state.secrets.push(body);
      return result({ name: body.name });
    }
    if (pathName === '/accounts/acct/access/apps' && method === 'GET') {
      return paginate(state.apps, url);
    }
    if (pathName === '/accounts/acct/access/apps' && method === 'POST') {
      appCounter += 1;
      const app = { id: `app-${appCounter}`, aud: `aud-${appCounter}`, ...body };
      state.apps.push(app);
      return result(app);
    }
    const appMatch = pathName.match(/^\/accounts\/acct\/access\/apps\/([^/]+)$/);
    if (appMatch && method === 'PUT') {
      const app = state.apps.find((item) => item.id === appMatch[1]);
      if (!app) return fail(404, 'app not found');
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
        return paginate(
          state.policies.filter((item) => item.appId === appId),
          url
        );
      }
      if (method === 'POST') {
        policyCounter += 1;
        const policy = { id: `policy-${policyCounter}`, appId, ...body };
        state.policies.push(policy);
        return result(policy);
      }
      if (method === 'PUT') {
        const policy = state.policies.find((item) => item.id === policyId);
        if (!policy) return fail(404, 'policy not found');
        Object.assign(policy, body);
        return result(policy);
      }
    }
    if (pathName === '/accounts/acct/access/service_tokens') {
      if (method === 'GET') {
        return paginate(
          state.tokens.map((item) => ({
            id: item.id,
            name: item.name,
            client_id: item.client_id,
          })),
          url
        );
      }
      if (method === 'POST') {
        tokenCounter += 1;
        const token = {
          id: `token-${tokenCounter}`,
          name: body.name,
          client_id: `client-${tokenCounter}`,
          client_secret: `secret-${tokenCounter}`,
        };
        state.tokens.push(token);
        return result(token);
      }
    }
    const tokenMatch = pathName.match(/^\/accounts\/acct\/access\/service_tokens\/([^/]+)$/);
    if (tokenMatch && method === 'DELETE') {
      const id = tokenMatch[1];
      if (!state.tokens.some((item) => item.id === id)) return fail(404, 'token not found');
      state.tokens = state.tokens.filter((item) => item.id !== id);
      return result({ id });
    }
    return fail(404, `unhandled ${method} ${pathName}`);
  }

  async function fetchMock(input, init = {}) {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.cloudflare.com');
    const pathName = url.pathname.replace('/client/v4', '');
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { method, path: pathName, url, body, authorization: init.headers?.Authorization };
    calls.push(call);
    if (options.onCall) {
      const decision = options.onCall(call);
      if (decision === 'network') throw new TypeError('fetch failed');
      if (decision === 'timeout') {
        const error = new Error('timeout');
        error.name = 'TimeoutError';
        throw error;
      }
      if (decision === 'drop-response') {
        await handle(call);
        throw new TypeError('fetch failed');
      }
      if (decision instanceof Response) return decision;
    }
    return await handle(call);
  }

  return { state, calls, fetchMock };
}

const baseOptions = {
  accountId: 'acct',
  teamDomain: 'https://team.cloudflareaccess.com/',
  adminEmail: 'admin@example.com',
  workerName: 'menav-backend',
  dbName: 'menav-db',
  pagesProject: 'menav',
  githubRepo: 'rbetree/menav',
  configName: 'wrangler.jsonc',
  dryRun: false,
  check: false,
  rotate: false,
};

const baseEnv = {
  CLOUDFLARE_API_TOKEN: 'install-secret-token',
  MENAV_RUNTIME_CF_API_TOKEN: 'runtime-secret-token',
};

function sequentialBytes(values) {
  let index = 0;
  return (size) => {
    const byte = values[Math.min(index, values.length - 1)];
    index += 1;
    return Buffer.alloc(size, byte);
  };
}

test('backend:setup 参数解析与 dry-run 只输出离线说明并标明未经核验', async () => {
  assert.equal(parseSetupArgs(['--worker-subdomain=abc']).options.workerSubdomain, 'abc');
  assert.equal(parseSetupArgs(['--admin-email=a@b.com']).options.adminEmail, 'a@b.com');
  assert.equal(parseSetupArgs(['--check']).options.check, true);
  assert.equal(parseSetupArgs(['--rotate']).options.rotate, true);
  assert.equal(
    parseSetupArgs(['--config=wrangler.test.jsonc']).options.configName,
    'wrangler.test.jsonc'
  );
  assert.deepEqual(parseSetupArgs(['--wat']).unknown, ['--wat']);
  assert.deepEqual(parseSetupArgs(['--account-id']).unknown, ['--account-id']);
  const root = tempRepo();
  const capture = captureLogger();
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
    logger: capture.logger,
  });
  assert.equal(code, 0);
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(path.join(root, 'workers', 'wrangler.jsonc')), false);
  assert.match(capture.lines.join('\n'), /未经核验/);
});

test('backend:setup 缺参数时不发请求、不创建资源', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  for (const missing of ['accountId', 'teamDomain', 'adminEmail']) {
    cf.calls.length = 0;
    const code = await runSetup({ ...baseOptions, [missing]: undefined }, root, {
      env: baseEnv,
      fetchImpl: cf.fetchMock,
      logger: silentLogger,
    });
    assert.equal(code, 1);
    assert.equal(cf.calls.length, 0);
  }
  cf.calls.length = 0;
  const checkCode = await runSetup({ ...baseOptions, check: true, adminEmail: undefined }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: silentLogger,
  });
  assert.equal(checkCode, 1);
  assert.equal(cf.calls.length, 0);
  assert.equal(fs.existsSync(stateFile(root)), false);
});

test('backend:setup 首次安装创建资源、回填配置并写入分离的 Worker secret 与 Pages 环境变量', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const capture = captureLogger();
  const buildToken = Buffer.alloc(32, 0xab).toString('hex');
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0xab),
    logger: capture.logger,
  });
  assert.equal(code, 0, capture.lines.join('\n'));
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
  assert.equal(cf.state.tokens.length, 1);
  assert.match(cf.state.tokens[0].name, /menav-pages-build-menav/);
  const adminPolicy = cf.state.policies.find((item) => item.name === 'Admin identity');
  const servicePolicy = cf.state.policies.find((item) => item.name === 'Build service auth');
  assert.equal(adminPolicy.decision, 'allow');
  assert.deepEqual(adminPolicy.include, [{ email: { email: 'admin@example.com' } }]);
  assert.equal(servicePolicy.decision, 'non_identity');
  assert.deepEqual(servicePolicy.include, [{ service_token: { token_id: 'token-1' } }]);
  assert.equal(JSON.stringify(cf.state.policies).includes('any_valid_service_token'), false);
  assert.equal(cf.state.secrets.length, 2);
  assert.deepEqual(cf.state.secrets.map((item) => item.name).sort(), [
    'BUILD_TOKEN',
    'CF_API_TOKEN',
  ]);
  assert.equal(cf.state.secrets.find((item) => item.name === 'BUILD_TOKEN').text, buildToken);
  assert.equal(
    cf.state.secrets.find((item) => item.name === 'CF_API_TOKEN').text,
    'runtime-secret-token'
  );
  const envVars = cf.state.patches[0].deployment_configs.production.env_vars;
  assert.equal(envVars.MENAV_BUILD_TOKEN.value, buildToken);
  assert.equal(envVars.MENAV_BACKEND_URL.value, 'https://menav-backend.mysub.workers.dev');
  assert.equal(envVars.CF_ACCESS_CLIENT_ID.value, 'client-1');
  assert.equal(envVars.CF_ACCESS_CLIENT_SECRET.value, 'secret-1');
  assert.equal(envVars.NODE_VERSION.value, '24');
  assert.ok(cf.calls.every((call) => call.authorization === 'Bearer install-secret-token'));

  const wrangler = fs.readFileSync(path.join(root, 'workers', 'wrangler.jsonc'), 'utf8');
  const d1Uuid = cf.state.d1[0].uuid;
  assert.match(wrangler, new RegExp(d1Uuid));
  assert.match(wrangler, /https:\/\/team\.cloudflareaccess\.com/);
  assert.match(wrangler, /aud-1/);
  assert.match(wrangler, /"CF_ACCOUNT_ID": "acct"/);
  assert.match(wrangler, /"CF_PAGES_PROJECT": "menav"/);

  const record = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(record.accountId, 'acct');
  assert.equal(record.workerHost, 'menav-backend.mysub.workers.dev');
  assert.equal(record.databaseUuid, d1Uuid);
  assert.equal(record.accessAppId, 'app-1');
  assert.equal(record.accessAppAud, 'aud-1');
  assert.equal(record.adminPolicyId, adminPolicy.id);
  assert.equal(record.serviceAuthPolicyId, servicePolicy.id);
  assert.equal(record.serviceTokenId, 'token-1');
  assert.equal(record.configured, true);

  const stateText = fs.readFileSync(stateFile(root), 'utf8');
  const printed = capture.lines.join('\n');
  for (const secret of ['install-secret-token', 'runtime-secret-token', buildToken, 'secret-1']) {
    assert.doesNotMatch(wrangler, new RegExp(secret));
    assert.doesNotMatch(printed, new RegExp(secret));
    assert.doesNotMatch(stateText, new RegExp(secret));
  }
  const nonAuthBodies = cf.calls
    .filter((call) => call.body)
    .map((call) => JSON.stringify(call.body))
    .join('\n');
  assert.doesNotMatch(nonAuthBodies, /install-secret-token/);
});

test('backend:setup 普通重跑跳过写入且不轮换凭证', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const first = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xab]),
    logger: silentLogger,
  });
  assert.equal(first, 0);
  const before = {
    tokens: JSON.stringify(cf.state.tokens),
    secrets: JSON.stringify(cf.state.secrets),
    patches: cf.state.patches.length,
  };
  cf.calls.length = 0;
  const capture = captureLogger();
  const rerun = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xcd]),
    logger: capture.logger,
  });
  assert.equal(rerun, 0, capture.lines.join('\n'));
  assert.equal(writes(cf.calls).length, 0);
  assert.equal(JSON.stringify(cf.state.tokens), before.tokens);
  assert.equal(JSON.stringify(cf.state.secrets), before.secrets);
  assert.equal(cf.state.patches.length, before.patches);
  assert.match(capture.lines.join('\n'), /现有配置有效，跳过写入（未轮换凭证）/);
});

test('backend:setup 显式 --rotate 准备新凭证、切换并仅按记录 ID 退役旧凭证', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const first = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xab]),
    logger: silentLogger,
  });
  assert.equal(first, 0);
  cf.state.tokens.push(
    { id: 'decoy-generic', name: 'menav-pages-build', client_id: 'client-decoy' },
    { id: 'decoy-site', name: 'menav-pages-build-menav', client_id: 'client-decoy-2' }
  );
  const firstRecord = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(firstRecord.serviceTokenId, 'token-1');
  cf.calls.length = 0;
  const capture = captureLogger();
  const rotated = await runSetup({ ...baseOptions, rotate: true }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xcd]),
    logger: capture.logger,
  });
  assert.equal(rotated, 0, capture.lines.join('\n'));
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-1'),
    false
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'decoy-generic'),
    true
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'decoy-site'),
    true
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-2'),
    true
  );
  const deleteCalls = cf.calls.filter((call) => call.method === 'DELETE');
  assert.deepEqual(
    deleteCalls.map((call) => call.path.split('/').pop()),
    ['token-1']
  );
  const servicePolicy = cf.state.policies.find((item) => item.name === 'Build service auth');
  assert.deepEqual(servicePolicy.include, [{ service_token: { token_id: 'token-2' } }]);
  const latestVars = cf.state.patches.at(-1).deployment_configs.production.env_vars;
  assert.equal(latestVars.CF_ACCESS_CLIENT_ID.value, 'client-2');
  assert.equal(latestVars.CF_ACCESS_CLIENT_SECRET.value, 'secret-2');
  assert.equal(latestVars.MENAV_BUILD_TOKEN.value, Buffer.alloc(32, 0xcd).toString('hex'));
  // 运行时 Token 未变化时不重写 CF_API_TOKEN，只写入新 BUILD_TOKEN。
  const rotateSecrets = cf.calls.filter(
    (call) => call.method === 'PUT' && call.path.endsWith('/secrets')
  );
  assert.deepEqual(
    rotateSecrets.map((call) => call.body.name),
    ['BUILD_TOKEN']
  );
  const record = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(record.serviceTokenId, 'token-2');
  assert.equal(record.serviceTokenClientId, 'client-2');
  assert.equal(record.pendingRotation, undefined);
  assert.notEqual(record.buildTokenFingerprint, firstRecord.buildTokenFingerprint);
});

test('backend:setup 自定义 Worker/D1 名称会同步写入 wrangler 配置', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({ scripts: ['custom-worker'] });
  const capture = captureLogger();
  const code = await runSetup(
    { ...baseOptions, workerName: 'custom-worker', dbName: 'custom-db' },
    root,
    {
      env: baseEnv,
      fetchImpl: cf.fetchMock,
      randomBytes: () => Buffer.alloc(32, 0x21),
      logger: capture.logger,
    }
  );
  assert.equal(code, 0, capture.lines.join('\n'));
  assert.equal(cf.state.apps[0].domain, 'custom-worker.mysub.workers.dev');
  const wrangler = fs.readFileSync(path.join(root, 'workers', 'wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /"name": "custom-worker"/);
  assert.match(wrangler, /"database_name": "custom-db"/);
  assert.match(wrangler, new RegExp(cf.state.d1[0].uuid));
});

test('backend:setup Worker 尚未部署时先回填配置，不写 Pages 环境变量与 Service Token', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({ scripts: [] });
  const capture = captureLogger();
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0xef),
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(cf.state.apps.length, 1);
  assert.equal(cf.state.policies.length, 1);
  assert.equal(cf.state.tokens.length, 0);
  assert.equal(cf.state.patches.length, 0);
  assert.equal(cf.state.secrets.length, 0);
  assert.equal(fs.existsSync(stateFile(root)), false);
  const wrangler = fs.readFileSync(path.join(root, 'workers', 'wrangler.jsonc'), 'utf8');
  assert.match(wrangler, new RegExp(cf.state.d1[0].uuid));
  assert.match(wrangler, /aud-1/);
  assert.match(capture.lines.join('\n'), /重新运行 npm run backend:setup/);
});

test('backend:setup 未设置环境变量时交互读取安装与运行时 Token', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const code = await runSetup(baseOptions, root, {
    env: {},
    promptToken: async () => 'prompt-token',
    promptRuntimeToken: async () => 'runtime-prompt-token',
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0x11),
    logger: silentLogger,
  });
  assert.equal(code, 0);
  assert.ok(cf.calls.every((call) => call.authorization === 'Bearer prompt-token'));
  assert.equal(
    cf.state.secrets.find((item) => item.name === 'CF_API_TOKEN').text,
    'runtime-prompt-token'
  );
});

test('backend:setup 安装身份与运行时 CF_API_TOKEN 必须分离', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const capture = captureLogger();
  const code = await runSetup(baseOptions, root, {
    env: { CLOUDFLARE_API_TOKEN: 'same-token', MENAV_RUNTIME_CF_API_TOKEN: 'same-token' },
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(cf.calls.length, 0);
  assert.match(capture.lines.join('\n'), /必须分离/);

  cf.calls.length = 0;
  const missingCapture = captureLogger();
  const missing = await runSetup(baseOptions, root, {
    env: { CLOUDFLARE_API_TOKEN: 'install-only' },
    promptRuntimeToken: async () => '',
    fetchImpl: cf.fetchMock,
    logger: missingCapture.logger,
  });
  assert.equal(missing, 1);
  assert.equal(cf.calls.length, 0);
  assert.match(missingCapture.lines.join('\n'), /缺少运行时 CF_API_TOKEN/);
});

test('backend:setup 探测遇 403 不创建资源', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({
    onCall: (call) =>
      call.method === 'GET' && call.path === '/accounts/acct/d1/database'
        ? Response.json(
            { success: false, errors: [{ message: 'Authentication error' }] },
            { status: 403 }
          )
        : undefined,
  });
  const capture = captureLogger();
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(writes(cf.calls).length, 0);
  assert.match(capture.lines.join('\n'), /缺少权限或 Token 无效/);
  assert.equal(fs.existsSync(stateFile(root)), false);
});

test('backend:setup 探测遇 429 限流不创建资源', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({
    onCall: (call) =>
      call.method === 'GET' && call.path === '/accounts/acct/pages/projects/menav'
        ? Response.json({ success: false, errors: [{ message: 'Rate limited' }] }, { status: 429 })
        : undefined,
  });
  const capture = captureLogger();
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(writes(cf.calls).length, 0);
  assert.match(capture.lines.join('\n'), /限流（HTTP 429）/);
});

test('backend:setup 探测超时不创建资源', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({
    onCall: (call) =>
      call.method === 'GET' && call.path === '/accounts/acct/d1/database' ? 'timeout' : undefined,
  });
  const capture = captureLogger();
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(writes(cf.calls).length, 0);
  assert.match(capture.lines.join('\n'), /请求超时/);
});

test('backend:setup 翻完分页后再判断 D1 是否存在，第二页命中时不重复创建', async () => {
  const root = writeWranglerConfig(wranglerRoot(), 'wrangler.jsonc', (text) =>
    text.replace('REPLACE_WITH_D1_DATABASE_ID', 'uuid-match')
  );
  const cf = mockCloudflare({
    pageSize: 1,
    d1: [
      { uuid: 'uuid-other', name: 'other-db' },
      { uuid: 'uuid-match', name: 'menav-db' },
    ],
  });
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0x33),
    logger: silentLogger,
  });
  assert.equal(code, 0);
  assert.equal(cf.state.d1.length, 2);
  assert.equal(
    cf.calls.some((call) => call.method === 'POST' && call.path === '/accounts/acct/d1/database'),
    false
  );
  const d1ListCalls = cf.calls.filter(
    (call) => call.method === 'GET' && call.path === '/accounts/acct/d1/database'
  );
  assert.deepEqual(
    d1ListCalls.map((call) => call.url.searchParams.get('page')),
    ['1', '2']
  );
});

test('backend:setup 第二页限流时停止且不创建资源', async () => {
  const root = writeWranglerConfig(wranglerRoot(), 'wrangler.jsonc', (text) =>
    text.replace('REPLACE_WITH_D1_DATABASE_ID', 'uuid-match')
  );
  const cf = mockCloudflare({
    pageSize: 1,
    d1: [
      { uuid: 'uuid-other', name: 'other-db' },
      { uuid: 'uuid-match', name: 'menav-db' },
    ],
    onCall: (call) =>
      call.method === 'GET' &&
      call.path === '/accounts/acct/d1/database' &&
      call.url.searchParams.get('page') === '2'
        ? Response.json({ success: false, errors: [{ message: 'Rate limited' }] }, { status: 429 })
        : undefined,
  });
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: silentLogger,
  });
  assert.equal(code, 1);
  assert.equal(writes(cf.calls).length, 0);
});

test('backend:setup 两个同账号站点交错执行不串用资源', async () => {
  const rootA = wranglerRoot();
  const rootB = wranglerRoot();
  const cf = mockCloudflare({ scripts: ['menav-backend', 'worker-a', 'worker-b'] });
  const siteA = {
    ...baseOptions,
    workerName: 'worker-a',
    dbName: 'db-a',
    pagesProject: 'site-a',
  };
  const siteB = {
    ...baseOptions,
    workerName: 'worker-b',
    dbName: 'db-b',
    pagesProject: 'site-b',
  };
  const run = (root, options, extra = {}) =>
    runSetup(options, root, {
      env: baseEnv,
      fetchImpl: cf.fetchMock,
      randomBytes: sequentialBytes([0x0a, 0x0b, 0x0c, 0x0d]),
      logger: silentLogger,
      ...extra,
    });
  assert.equal(await run(rootA, siteA), 0);
  assert.equal(await run(rootB, siteB), 0);
  assert.equal(await run(rootA, siteA), 0);
  assert.equal(cf.state.d1.length, 2);
  assert.equal(cf.state.pages.size, 2);
  assert.equal(cf.state.apps.length, 2);
  const appA = cf.state.apps.find((app) => app.domain === 'worker-a.mysub.workers.dev');
  const appB = cf.state.apps.find((app) => app.domain === 'worker-b.mysub.workers.dev');
  assert.ok(appA);
  assert.ok(appB);
  assert.equal(appA.name, 'MeNav Backend');
  assert.equal(appB.name, 'MeNav Backend');
  const recordA = readStateFile(rootA).environments['wrangler.jsonc'];
  const recordB = readStateFile(rootB).environments['wrangler.jsonc'];
  assert.notEqual(recordA.databaseUuid, recordB.databaseUuid);
  assert.notEqual(recordA.serviceTokenId, recordB.serviceTokenId);
  assert.equal(recordA.accessAppId, appA.id);
  assert.equal(recordB.accessAppId, appB.id);

  const tokenB = recordB.serviceTokenId;
  cf.calls.length = 0;
  assert.equal(await run(rootA, { ...siteA, rotate: true }), 0);
  assert.equal(
    cf.state.tokens.some((item) => item.id === tokenB),
    true
  );
  const rotateDeletes = cf.calls.filter((call) => call.method === 'DELETE');
  assert.ok(
    rotateDeletes.every((call) => !call.path.endsWith('/' + tokenB)),
    'A 的轮换不得删除 B 的 Service Token'
  );
  const policyB = cf.state.policies.filter((item) => item.appId === appB.id);
  assert.equal(policyB.length, 2);
  const servicePolicyB = policyB.find((item) => item.name === 'Build service auth');
  assert.deepEqual(servicePolicyB.include, [{ service_token: { token_id: tokenB } }]);

  cf.calls.length = 0;
  assert.equal(await run(rootB, siteB), 0);
  assert.equal(writes(cf.calls).length, 0);
  assert.equal(readStateFile(rootB).environments['wrangler.jsonc'].serviceTokenId, tokenB);
});

test('backend:setup 同名异域的遗留 Access 应用保持原状', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({
    apps: [
      {
        id: 'app-other',
        aud: 'aud-other',
        name: 'MeNav Backend',
        domain: 'menav-backend.othersub.workers.dev',
        type: 'self_hosted',
      },
    ],
  });
  cf.calls.length = 0;
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0x44),
    logger: silentLogger,
  });
  assert.equal(code, 0);
  const other = cf.state.apps.find((app) => app.id === 'app-other');
  assert.equal(other.domain, 'menav-backend.othersub.workers.dev');
  assert.equal(other.aud, 'aud-other');
  assert.equal(
    cf.calls.some((call) => call.method === 'PUT' && call.path.endsWith('/app-other')),
    false
  );
  const own = cf.state.apps.find((app) => app.id !== 'app-other');
  assert.equal(own.domain, 'menav-backend.mysub.workers.dev');
  assert.equal(readStateFile(root).environments['wrangler.jsonc'].accessAppId, own.id);
});

test('backend:setup 遗留无标识资源拒绝仅凭通用名称认领', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({
    d1: [{ uuid: 'uuid-legacy', name: 'menav-db' }],
    tokens: [{ id: 'legacy-token', name: 'menav-pages-build', client_id: 'client-legacy' }],
  });
  const capture = captureLogger();
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(writes(cf.calls).length, 0);
  assert.equal(cf.state.d1.length, 1);
  assert.equal(cf.state.d1[0].uuid, 'uuid-legacy');
  assert.match(capture.lines.join('\n'), /拒绝仅凭通用名称认领/);
  assert.equal(fs.existsSync(stateFile(root)), false);
});

test('backend:setup 不认领或删除遗留的通用名称 Service Token', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({
    tokens: [{ id: 'legacy-token', name: 'menav-pages-build', client_id: 'client-legacy' }],
  });
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0x55),
    logger: silentLogger,
  });
  assert.equal(code, 0);
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'legacy-token'),
    true
  );
  assert.equal(
    cf.calls.some((call) => call.method === 'DELETE'),
    false
  );
  const record = readStateFile(root).environments['wrangler.jsonc'];
  assert.notEqual(record.serviceTokenId, 'legacy-token');
  assert.match(
    cf.state.tokens.find((item) => item.id === record.serviceTokenId).name,
    /menav-pages-build-menav/
  );
});

test('backend:setup 测试与生产配置独立，其他环境同名时拒绝执行', async () => {
  const root = wranglerTestRoot();
  const cf = mockCloudflare({ scripts: ['menav-backend', 'menav-backend-staging'] });
  const productionCode = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0x10, 0x11]),
    logger: silentLogger,
  });
  assert.equal(productionCode, 0);
  cf.calls.length = 0;
  const capture = captureLogger();
  const conflict = await runSetup({ ...baseOptions, configName: 'wrangler.test.jsonc' }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0x12),
    logger: capture.logger,
  });
  assert.equal(conflict, 1);
  assert.equal(cf.calls.length, 0);
  assert.match(capture.lines.join('\n'), /不同环境必须使用独立资源/);
  assert.equal(readStateFile(root).environments['wrangler.test.jsonc'], undefined);

  const testOptions = {
    ...baseOptions,
    configName: 'wrangler.test.jsonc',
    workerName: 'menav-backend-staging',
    dbName: 'menav-db-staging',
    pagesProject: 'menav-staging',
  };
  const testCode = await runSetup(testOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0x13, 0x14]),
    logger: silentLogger,
  });
  assert.equal(testCode, 0);
  const state = readStateFile(root);
  assert.ok(state.environments['wrangler.jsonc']);
  assert.ok(state.environments['wrangler.test.jsonc']);
  assert.notEqual(
    state.environments['wrangler.jsonc'].databaseUuid,
    state.environments['wrangler.test.jsonc'].databaseUuid
  );
  const testWrangler = fs.readFileSync(path.join(root, 'workers', 'wrangler.test.jsonc'), 'utf8');
  assert.match(testWrangler, /menav-db-staging/);
  assert.match(testWrangler, /menav-staging/);
  assert.doesNotMatch(testWrangler, /REPLACE_WITH_STAGING_D1_DATABASE_ID/);
});

test('backend:setup 测试配置与生产配置文件同名时拒绝执行', async () => {
  const root = wranglerTestRoot();
  writeWranglerConfig(root, 'wrangler.jsonc', (text) =>
    text
      .replace('REPLACE_WITH_D1_DATABASE_ID', '11111111-1111-1111-1111-999999999999')
      .replace('"menav-backend"', '"menav-backend-staging"')
      .replace('"menav-db"', '"menav-db-staging"')
  );
  const cf = mockCloudflare();
  const capture = captureLogger();
  const code = await runSetup(
    {
      ...baseOptions,
      configName: 'wrangler.test.jsonc',
      workerName: 'menav-backend-staging',
      dbName: 'menav-db-staging',
      pagesProject: 'menav-staging',
    },
    root,
    { env: baseEnv, fetchImpl: cf.fetchMock, logger: capture.logger }
  );
  assert.equal(code, 1);
  assert.equal(cf.calls.length, 0);
  assert.match(capture.lines.join('\n'), /Worker 名与 wrangler\.jsonc 相同/);
});

test('backend:setup 无 Git 授权时不创建资源并给出单独建项目路径', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({
    onCall: (call) =>
      call.method === 'POST' && call.path === '/accounts/acct/pages/projects'
        ? Response.json(
            { success: false, errors: [{ message: 'GitHub App not installed' }] },
            { status: 403 }
          )
        : undefined,
  });
  const capture = captureLogger();
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(cf.state.d1.length, 0);
  assert.equal(cf.state.apps.length, 0);
  assert.equal(cf.state.tokens.length, 0);
  assert.equal(fs.existsSync(stateFile(root)), false);
  assert.match(capture.lines.join('\n'), /授权 GitHub App/);
  assert.match(capture.lines.join('\n'), /--pages-project/);
});

test('backend:setup 已有 Pages 直传项目、错误仓库或未关闭自动部署时停止且保持原状', async () => {
  const cases = [
    {
      label: '直传项目',
      project: validPagesProject({ source: null }),
      pattern: /不是 Git 来源|Direct Upload/,
    },
    {
      label: '错误仓库',
      project: validPagesProject({
        source: {
          type: 'github',
          config: {
            owner: 'other',
            repo_name: 'fork',
            production_branch: 'main',
            deployments_enabled: false,
            production_deployments_enabled: false,
            preview_deployment_setting: 'none',
          },
        },
      }),
      pattern: /来源仓库.*不一致/,
    },
    {
      label: '自动生产部署未关闭',
      project: validPagesProject({
        source: {
          type: 'github',
          config: {
            owner: 'rbetree',
            repo_name: 'menav',
            production_branch: 'main',
            deployments_enabled: false,
            production_deployments_enabled: true,
            preview_deployment_setting: 'none',
          },
        },
      }),
      pattern: /生产自动部署/,
    },
    {
      label: '预览自动部署未关闭',
      project: validPagesProject({
        source: {
          type: 'github',
          config: {
            owner: 'rbetree',
            repo_name: 'menav',
            production_branch: 'main',
            deployments_enabled: false,
            production_deployments_enabled: false,
            preview_deployment_setting: 'all',
          },
        },
      }),
      pattern: /预览自动部署/,
    },
    {
      label: '构建命令不一致',
      project: validPagesProject({
        build_config: { build_command: 'npm run build', destination_dir: 'dist' },
      }),
      pattern: /构建命令/,
    },
    {
      label: '输出目录不一致',
      project: validPagesProject({
        build_config: { build_command: 'npm run build:snapshot', destination_dir: 'public' },
      }),
      pattern: /输出目录/,
    },
    {
      label: '生产分支不一致',
      project: validPagesProject({
        source: {
          type: 'github',
          config: {
            owner: 'rbetree',
            repo_name: 'menav',
            production_branch: 'develop',
            deployments_enabled: false,
            production_deployments_enabled: false,
            preview_deployment_setting: 'none',
          },
        },
      }),
      pattern: /生产分支/,
    },
    {
      label: 'Git 自动部署未关闭',
      project: validPagesProject({
        source: {
          type: 'github',
          config: {
            owner: 'rbetree',
            repo_name: 'menav',
            production_branch: 'main',
            deployments_enabled: true,
            production_deployments_enabled: false,
            preview_deployment_setting: 'none',
          },
        },
      }),
      pattern: /未关闭 Git 自动部署/,
    },
  ];
  for (const item of cases) {
    const root = wranglerRoot();
    const cf = mockCloudflare({ pages: [item.project] });
    const capture = captureLogger();
    const code = await runSetup(baseOptions, root, {
      env: baseEnv,
      fetchImpl: cf.fetchMock,
      logger: capture.logger,
    });
    assert.equal(code, 1, item.label);
    assert.equal(writes(cf.calls).length, 0, item.label);
    assert.match(capture.lines.join('\n'), item.pattern, item.label);
    assert.match(capture.lines.join('\n'), /--pages-project/, item.label);
  }
});

test('backend:setup 已有 Pages 项目时必须提供 --github-repo 才能核对', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({ pages: [validPagesProject()] });
  const capture = captureLogger();
  const code = await runSetup({ ...baseOptions, githubRepo: undefined }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(writes(cf.calls).length, 0);
  assert.match(capture.lines.join('\n'), /必须提供 --github-repo/);
});

test('backend:setup 新建 Pages 项目缺少 --github-repo 时不创建', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const capture = captureLogger();
  const code = await runSetup({ ...baseOptions, githubRepo: undefined }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
  });
  assert.equal(code, 1);
  assert.equal(writes(cf.calls).length, 0);
  assert.match(capture.lines.join('\n'), /需要 --github-repo/);
});

test('backend:setup 认领已有 Access 应用时收窄 Service Auth 策略并核对管理员邮箱', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare({
    apps: [
      {
        id: 'app-1',
        aud: 'aud-1',
        name: 'MeNav Backend',
        domain: 'menav-backend.mysub.workers.dev',
        type: 'self_hosted',
      },
    ],
    policies: [
      {
        id: 'policy-1',
        appId: 'app-1',
        name: 'Admin identity',
        decision: 'allow',
        include: [{ email: { email: 'old@example.com' } }],
      },
      {
        id: 'policy-2',
        appId: 'app-1',
        name: 'Build service auth',
        decision: 'non_identity',
        include: [{ any_valid_service_token: {} }],
      },
    ],
  });
  const code = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: () => Buffer.alloc(32, 0x66),
    logger: silentLogger,
  });
  assert.equal(code, 0);
  const adminPolicy = cf.state.policies.find((item) => item.id === 'policy-1');
  assert.deepEqual(adminPolicy.include, [{ email: { email: 'admin@example.com' } }]);
  const servicePolicy = cf.state.policies.find((item) => item.id === 'policy-2');
  assert.deepEqual(servicePolicy.include, [{ service_token: { token_id: 'token-1' } }]);
  assert.equal(cf.state.policies.length, 2);
});

test('backend:setup 轮换时 Pages 写入失败保留旧凭证与恢复点，再次运行完成切换', async () => {
  const root = wranglerRoot();
  let failPagesPatch = false;
  const cf = mockCloudflare({
    onCall: (call) =>
      failPagesPatch &&
      call.method === 'PATCH' &&
      call.path.startsWith('/accounts/acct/pages/projects/')
        ? Response.json({ success: false, errors: [{ message: 'write failed' }] }, { status: 500 })
        : undefined,
  });
  assert.equal(
    await runSetup(baseOptions, root, {
      env: baseEnv,
      fetchImpl: cf.fetchMock,
      randomBytes: sequentialBytes([0xab]),
      logger: silentLogger,
    }),
    0
  );
  const pagesBefore = JSON.stringify(cf.state.pages.get('menav').deployment_configs);
  failPagesPatch = true;
  const capture = captureLogger();
  const failed = await runSetup({ ...baseOptions, rotate: true }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xcd, 0xce]),
    logger: capture.logger,
  });
  assert.equal(failed, 1);
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-1'),
    true
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-2'),
    true
  );
  assert.equal(JSON.stringify(cf.state.pages.get('menav').deployment_configs), pagesBefore);
  const servicePolicy = cf.state.policies.find((item) => item.name === 'Build service auth');
  assert.deepEqual(servicePolicy.include.map((rule) => rule.service_token.token_id).sort(), [
    'token-1',
    'token-2',
  ]);
  const pendingState = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(pendingState.pendingRotation.stage, 'prepared');
  assert.equal(pendingState.pendingRotation.newServiceTokenId, 'token-2');
  const stateText = fs.readFileSync(stateFile(root), 'utf8');
  const newBuildToken = Buffer.alloc(32, 0xcd).toString('hex');
  for (const secret of [newBuildToken, 'secret-2', 'runtime-secret-token']) {
    assert.doesNotMatch(stateText, new RegExp(secret));
  }
  assert.match(capture.lines.join('\n'), /旧 Service Token token-1 保持有效、未删除/);

  failPagesPatch = false;
  cf.calls.length = 0;
  const resumed = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xdd, 0xde]),
    logger: silentLogger,
  });
  assert.equal(resumed, 0);
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-1'),
    false
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-2'),
    false
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-3'),
    true
  );
  const record = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(record.serviceTokenId, 'token-3');
  assert.equal(record.pendingRotation, undefined);
  assert.equal(record.configured, true);
});

test('backend:setup Worker 写入后断网保留旧 Token 与恢复点，再次运行只退役旧凭证', async () => {
  const root = wranglerRoot();
  let dropRetirePolicy = false;
  const cf = mockCloudflare({
    onCall: (call) => {
      if (
        dropRetirePolicy &&
        call.method === 'PUT' &&
        call.path.includes('/policies/') &&
        Array.isArray(call.body?.include) &&
        call.body.include.length === 1 &&
        call.body.include[0]?.service_token?.token_id === 'token-2'
      ) {
        return 'network';
      }
      return undefined;
    },
  });
  assert.equal(
    await runSetup(baseOptions, root, {
      env: baseEnv,
      fetchImpl: cf.fetchMock,
      randomBytes: sequentialBytes([0xab]),
      logger: silentLogger,
    }),
    0
  );
  dropRetirePolicy = true;
  cf.calls.length = 0;
  const capture = captureLogger();
  const failed = await runSetup({ ...baseOptions, rotate: true }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xcd, 0xce]),
    logger: capture.logger,
  });
  assert.equal(failed, 1);
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-1'),
    true
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-2'),
    true
  );
  const stateAfterFail = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(stateAfterFail.pendingRotation.stage, 'worker-written');
  const workerWrites = cf.calls.filter(
    (call) => call.method === 'PUT' && call.path.endsWith('/secrets')
  );
  assert.deepEqual(
    workerWrites.map((call) => call.body.name),
    ['BUILD_TOKEN']
  );
  assert.equal(workerWrites[0].body.text, Buffer.alloc(32, 0xce).toString('hex'));
  assert.match(capture.lines.join('\n'), /旧 Service Token token-1 仍保留/);

  dropRetirePolicy = false;
  cf.calls.length = 0;
  const resumed = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xdd]),
    logger: silentLogger,
  });
  assert.equal(resumed, 0);
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-1'),
    false
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-2'),
    true
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-3'),
    false
  );
  assert.equal(
    cf.calls.some((call) => call.method === 'POST' && call.path.endsWith('/service_tokens')),
    false
  );
  assert.equal(readStateFile(root).environments['wrangler.jsonc'].serviceTokenId, 'token-2');
});

test('backend:setup Pages 响应丢失时保留恢复点，再次运行以新凭证完成并清理记录 ID', async () => {
  const root = wranglerRoot();
  let dropPagesPatch = false;
  const cf = mockCloudflare({
    onCall: (call) => {
      if (
        dropPagesPatch &&
        call.method === 'PATCH' &&
        call.path.startsWith('/accounts/acct/pages/projects/')
      ) {
        return 'drop-response';
      }
      return undefined;
    },
  });
  assert.equal(
    await runSetup(baseOptions, root, {
      env: baseEnv,
      fetchImpl: cf.fetchMock,
      randomBytes: sequentialBytes([0xab]),
      logger: silentLogger,
    }),
    0
  );
  dropPagesPatch = true;
  const failed = await runSetup({ ...baseOptions, rotate: true }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xcd, 0xce]),
    logger: silentLogger,
  });
  assert.equal(failed, 1);
  assert.equal(
    cf.state.pages.get('menav').deployment_configs.production.env_vars.CF_ACCESS_CLIENT_ID.value,
    'client-2'
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-1'),
    true
  );
  const pendingState = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(pendingState.pendingRotation.stage, 'prepared');

  dropPagesPatch = false;
  cf.calls.length = 0;
  const resumed = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xdd, 0xde]),
    logger: silentLogger,
  });
  assert.equal(resumed, 0);
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-1'),
    false
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-2'),
    false
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-3'),
    true
  );
  const record = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(record.serviceTokenId, 'token-3');
  assert.equal(record.pendingRotation, undefined);
});

test('backend:setup --check 只读核对归属、权限、部署与首发条件', async () => {
  const root = writeWranglerConfig(wranglerRoot(), 'wrangler.jsonc', (text) =>
    text
      .replace('REPLACE_WITH_D1_DATABASE_ID', '11111111-1111-1111-1111-000000000001')
      .replace('REPLACE_WITH_TEAM.cloudflareaccess.com', 'team.cloudflareaccess.com')
      .replace('REPLACE_WITH_ACCESS_AUD', 'aud-1')
      .replace('REPLACE_WITH_ACCOUNT_ID', 'acct')
      .replace('REPLACE_WITH_PAGES_PROJECT', 'menav')
  );
  seedOwnedState(root);
  const cf = mockCloudflare({
    d1: [{ uuid: '11111111-1111-1111-1111-000000000001', name: 'menav-db' }],
    pages: [
      validPagesProject({
        deployment_configs: completePagesEnv('client-1'),
        canonical_deployment: { id: 'deploy-1', url: 'https://deploy-1.menav.pages.dev' },
      }),
    ],
    apps: [
      {
        id: 'app-1',
        aud: 'aud-1',
        name: 'MeNav Backend',
        domain: 'menav-backend.mysub.workers.dev',
        type: 'self_hosted',
      },
    ],
    policies: [
      {
        id: 'policy-1',
        appId: 'app-1',
        name: 'Admin identity',
        decision: 'allow',
        include: [{ email: { email: 'admin@example.com' } }],
      },
      {
        id: 'policy-2',
        appId: 'app-1',
        name: 'Build service auth',
        decision: 'non_identity',
        include: [{ service_token: { token_id: 'token-1' } }],
      },
    ],
    tokens: [{ id: 'token-1', name: 'menav-pages-build-menav-abcd', client_id: 'client-1' }],
  });
  const stateBefore = fs.readFileSync(stateFile(root), 'utf8');
  const capture = captureLogger();
  const code = await runSetup({ ...baseOptions, check: true }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
    d1Query: async (sql) =>
      sql.includes('sqlite_master')
        ? ['settings', 'pages', 'categories', 'sites', 'content_state', 'publication'].map(
            (name) => ({ name })
          )
        : [{ count: 0 }],
  });
  assert.equal(code, 0, capture.lines.join('\n'));
  assert.equal(writes(cf.calls).length, 0);
  assert.equal(fs.readFileSync(stateFile(root), 'utf8'), stateBefore);
  const text = capture.lines.join('\n');
  assert.match(text, /D1 迁移已就绪/);
  assert.match(text, /D1 为空库，可经授权管理员登录后台导入 seed/);
  assert.match(text, /管理员身份策略仅允许 admin@example.com/);
  assert.match(text, /Service Auth 策略仅允许本站构建身份/);
  assert.match(text, /Pages 已有生产部署 deploy-1/);
  assert.match(text, /首次发布必须使用真实管理员身份登录管理台/);
  assert.match(text, /backend:doctor 只能核实名称齐全/);
});

test('backend:setup --check 报告非空库、未迁移与 Worker 未部署', async () => {
  const root = writeWranglerConfig(wranglerRoot(), 'wrangler.jsonc', (text) =>
    text
      .replace('REPLACE_WITH_D1_DATABASE_ID', '11111111-1111-1111-1111-000000000001')
      .replace('REPLACE_WITH_ACCOUNT_ID', 'acct')
  );
  seedOwnedState(root);
  const cf = mockCloudflare({
    d1: [{ uuid: '11111111-1111-1111-1111-000000000001', name: 'menav-db' }],
    pages: [validPagesProject({ deployment_configs: completePagesEnv('client-1') })],
    apps: [
      {
        id: 'app-1',
        aud: 'aud-1',
        name: 'MeNav Backend',
        domain: 'menav-backend.mysub.workers.dev',
        type: 'self_hosted',
      },
    ],
    policies: [
      {
        id: 'policy-1',
        appId: 'app-1',
        name: 'Admin identity',
        decision: 'allow',
        include: [{ email: { email: 'admin@example.com' } }],
      },
      {
        id: 'policy-2',
        appId: 'app-1',
        name: 'Build service auth',
        decision: 'non_identity',
        include: [{ service_token: { token_id: 'token-1' } }],
      },
    ],
    tokens: [{ id: 'token-1', name: 'menav-pages-build-menav-abcd', client_id: 'client-1' }],
    scripts: [],
  });
  const nonEmpty = captureLogger();
  const code = await runSetup({ ...baseOptions, check: true }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: nonEmpty.logger,
    d1Query: async (sql) =>
      sql.includes('sqlite_master')
        ? ['settings', 'pages', 'categories', 'sites', 'content_state', 'publication'].map(
            (name) => ({ name })
          )
        : [{ count: 5 }],
  });
  assert.equal(code, 0, nonEmpty.lines.join('\n'));
  assert.match(nonEmpty.lines.join('\n'), /D1 已有 5 条页面/);
  assert.match(nonEmpty.lines.join('\n'), /导出备份/);
  assert.match(nonEmpty.lines.join('\n'), /尚未部署/);

  const unmigrated = captureLogger();
  const unmigratedCode = await runSetup({ ...baseOptions, check: true }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: unmigrated.logger,
    d1Query: async () => [],
  });
  assert.equal(unmigratedCode, 0);
  assert.match(unmigrated.lines.join('\n'), /D1 尚未迁移/);
});

test('backend:setup --check 发现管理员策略、Service Auth 范围与不安全开发模式问题', async () => {
  const root = writeWranglerConfig(wranglerRoot(), 'wrangler.jsonc', (text) =>
    text.replace('REPLACE_WITH_ACCOUNT_ID', 'acct')
  );
  fs.writeFileSync(path.join(root, 'workers', '.dev.vars'), 'ALLOW_INSECURE_DEV=1\n', 'utf8');
  const cf = mockCloudflare({
    apps: [
      {
        id: 'app-1',
        aud: 'aud-1',
        name: 'MeNav Backend',
        domain: 'menav-backend.mysub.workers.dev',
        type: 'self_hosted',
      },
    ],
    policies: [
      {
        id: 'policy-1',
        appId: 'app-1',
        name: 'Admin identity',
        decision: 'allow',
        include: [
          { email: { email: 'other@example.com' } },
          { service_token: { token_id: 'token-x' } },
        ],
      },
      {
        id: 'policy-2',
        appId: 'app-1',
        name: 'Build service auth',
        decision: 'non_identity',
        include: [{ any_valid_service_token: {} }],
      },
    ],
  });
  const capture = captureLogger();
  const code = await runSetup({ ...baseOptions, check: true }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
    d1Query: async () => [],
  });
  assert.equal(code, 1);
  const text = capture.lines.join('\n');
  assert.match(text, /管理员策略未包含管理员邮箱 admin@example\.com/);
  assert.match(text, /不能用服务身份代替管理员/);
  assert.match(text, /any_valid_service_token/);
  assert.match(text, /禁止使用不安全开发模式/);
  assert.equal(writes(cf.calls).length, 0);
});

test('backend:setup --check 在归属记录与实际资源不一致时报错且不修改', async () => {
  const root = writeWranglerConfig(wranglerRoot(), 'wrangler.jsonc', (text) =>
    text.replace('REPLACE_WITH_ACCOUNT_ID', 'acct')
  );
  seedOwnedState(root);
  const cf = mockCloudflare({
    d1: [{ uuid: '11111111-1111-1111-1111-000000000001', name: 'menav-db' }],
    pages: [validPagesProject({ deployment_configs: completePagesEnv('client-1') })],
    apps: [
      {
        id: 'app-1',
        aud: 'aud-1',
        name: 'MeNav Backend',
        domain: 'other-host.mysub.workers.dev',
        type: 'self_hosted',
      },
    ],
    policies: [
      {
        id: 'policy-1',
        appId: 'app-1',
        name: 'Admin identity',
        decision: 'allow',
        include: [{ email: { email: 'admin@example.com' } }],
      },
      {
        id: 'policy-2',
        appId: 'app-1',
        name: 'Build service auth',
        decision: 'non_identity',
        include: [{ service_token: { token_id: 'token-1' } }],
      },
    ],
    tokens: [{ id: 'token-1', name: 'menav-pages-build-menav-abcd', client_id: 'client-1' }],
  });
  const capture = captureLogger();
  const code = await runSetup({ ...baseOptions, check: true }, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
    d1Query: async () => [],
  });
  assert.equal(code, 1);
  assert.match(capture.lines.join('\n'), /与本站 menav-backend\.mysub\.workers\.dev 不一致/);
  assert.equal(writes(cf.calls).length, 0);
});

test('backend:setup --check 拒绝安装身份与运行时 Token 相同', async () => {
  const root = wranglerRoot();
  const cf = mockCloudflare();
  const capture = captureLogger();
  const code = await runSetup({ ...baseOptions, check: true }, root, {
    env: { CLOUDFLARE_API_TOKEN: 'same-token', MENAV_RUNTIME_CF_API_TOKEN: 'same-token' },
    fetchImpl: cf.fetchMock,
    logger: capture.logger,
    d1Query: async () => [],
  });
  assert.equal(code, 1);
  assert.match(capture.lines.join('\n'), /不能使用同一个 Token/);
  assert.equal(writes(cf.calls).length, 0);
});

test('backend:setup 首次安装中断后再次运行会修复并切换到新凭证', async () => {
  const root = wranglerRoot();
  let failPagesPatch = true;
  const cf = mockCloudflare({
    onCall: (call) =>
      failPagesPatch &&
      call.method === 'PATCH' &&
      call.path.startsWith('/accounts/acct/pages/projects/')
        ? Response.json({ success: false, errors: [{ message: 'write failed' }] }, { status: 500 })
        : undefined,
  });
  const capture = captureLogger();
  const failed = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xab, 0xac]),
    logger: capture.logger,
  });
  assert.equal(failed, 1);
  const partial = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(partial.configured, false);
  assert.equal(partial.serviceTokenId, 'token-1');
  assert.equal(cf.state.secrets.length, 0);
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-1'),
    true
  );

  failPagesPatch = false;
  cf.calls.length = 0;
  const repaired = await runSetup(baseOptions, root, {
    env: baseEnv,
    fetchImpl: cf.fetchMock,
    randomBytes: sequentialBytes([0xcd, 0xce, 0xcf]),
    logger: silentLogger,
  });
  assert.equal(repaired, 0);
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-1'),
    false
  );
  assert.equal(
    cf.state.tokens.some((item) => item.id === 'token-2'),
    true
  );
  assert.equal(
    cf.state.pages.get('menav').deployment_configs.production.env_vars.CF_ACCESS_CLIENT_ID.value,
    'client-2'
  );
  const secrets = cf.state.secrets.map((item) => item.name).sort();
  assert.deepEqual(secrets, ['BUILD_TOKEN', 'CF_API_TOKEN']);
  const record = readStateFile(root).environments['wrangler.jsonc'];
  assert.equal(record.configured, true);
  assert.equal(record.serviceTokenId, 'token-2');
  assert.equal(record.pendingRotation, undefined);
});
