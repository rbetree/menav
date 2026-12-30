const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runSetup } = require('../scripts/lib/setup/engine.cjs');
const { createResult } = require('../scripts/lib/setup/result.cjs');
const { redactText } = require('../scripts/lib/setup/redact.cjs');
const { createMockPlatformAdapter } = require('./helpers/setup-mock-adapter.ts');
const {
  repoRoot,
  makeTempDir,
  createCapture,
  removeDir,
} = require('./helpers/setup-test-utils.ts');

const PACKAGE_CONTENT = Buffer.from(JSON.stringify({ name: 'menav', version: '2.0.0' })).toString(
  'base64'
);

function makeMinimalRepo() {
  const tmp = makeTempDir('menav-gh-pages-');
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(tmp, 'package.json'));
  fs.copyFileSync(path.join(repoRoot, 'package-lock.json'), path.join(tmp, 'package-lock.json'));
  fs.cpSync(path.join(repoRoot, 'config', '_default'), path.join(tmp, 'config', '_default'), {
    recursive: true,
  });
  fs.mkdirSync(path.join(tmp, 'content'), { recursive: true });
  return tmp;
}

function baseResponses(overrides = {}) {
  return {
    'api user': { login: 'tester' },
    'api repos/o/r': {
      full_name: 'o/r',
      visibility: 'public',
      private: false,
      default_branch: 'main',
      permissions: { admin: true, push: true, pull: true },
    },
    'api repos/o/r/contents/package.json': { content: PACKAGE_CONTENT, encoding: 'base64' },
    'api repos/o/r/contents/.github/workflows/deploy.yml': { content: '', encoding: 'base64' },
    'api repos/o/r/branches/main': { name: 'main' },
    'api repos/o/r/actions/workflows/deploy.yml': {
      id: 1,
      state: 'active',
      path: '.github/workflows/deploy.yml',
    },
    ...overrides,
  };
}

function makeGhMock(responses) {
  const calls = [];
  const notFound = () => ({
    status: 1,
    stdout: '',
    stderr: 'gh: Not Found (HTTP 404)',
    timedOut: false,
    errorCode: null,
    signal: null,
  });
  const runGh = (args) => {
    const key = args.join(' ');
    calls.push(key);
    if (!Object.prototype.hasOwnProperty.call(responses, key)) return notFound();
    const value = responses[key];
    if (value === null) return notFound();
    if (
      value &&
      typeof value === 'object' &&
      ('stderr' in value || 'timedOut' in value || 'errorCode' in value)
    ) {
      return {
        status: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        errorCode: null,
        signal: null,
        ...value,
      };
    }
    return {
      status: 0,
      stdout: JSON.stringify(value),
      stderr: '',
      timedOut: false,
      errorCode: null,
      signal: null,
    };
  };
  return { runGh, calls };
}

async function runGithubPlan(responses, extraArgs = [], options = {}) {
  const tmp = makeMinimalRepo();
  const { runGh, calls } = makeGhMock(responses);
  const stdout = createCapture();
  const stderr = createCapture();
  const env = { ...process.env, NO_COLOR: '1', ...(options.env || {}) };
  try {
    const code = await runSetup(
      ['--target', 'github-pages', '--plan', '--json', '--repo', 'o/r', ...extraArgs],
      { repoRoot: tmp, runGh, env, stdout: stdout.stream, stderr: stderr.stream }
    );
    const text = stdout.text().trim();
    let result = null;
    try {
      result = JSON.parse(text);
    } catch {
      result = null;
    }
    return { code, result, stdout: text, stderr: stderr.text(), calls, tmp };
  } finally {
    removeDir(tmp);
  }
}

test('setup github-pages：只读计划成功时列出资源、可见性、预期变更与授权项', async () => {
  const { code, result, stdout, stderr } = await runGithubPlan(baseResponses());
  assert.equal(code, 0, stderr);
  assert.ok(stdout.split('\n').length === 1, 'stdout 应只有一个 JSON 对象');
  assert.equal(stderr, '');
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.target, 'github-pages');
  assert.equal(result.mode, 'plan');
  assert.equal(result.status, 'ok');
  assert.equal(result.url, 'https://o.github.io/r/');
  assert.equal(result.built, false);
  assert.equal(result.deployed, false);
  assert.deepEqual(result.verification, { status: 'not_run' });
  assert.equal(result.steps.length, 12);
  result.steps.forEach((step) => {
    const expected =
      step.name === 'inspect_dependencies'
        ? 'missing'
        : step.name === 'inspect_git'
          ? 'skipped'
          : 'ok';
    assert.equal(step.status, expected, `${step.name}: ${step.detail}`);
  });
  assert.equal(
    result.steps.find((step) => step.name === 'inspect_repository').detail.includes('public'),
    true
  );
  const changeKinds = result.changes.map((change) => change.kind);
  assert.deepEqual(changeKinds, ['install', 'create_pages_site', 'trigger_workflow_run']);
  const pagesChange = result.changes.find((change) => change.kind === 'create_pages_site');
  assert.equal(pagesChange.requiresAuthorization, true);
  assert.equal(pagesChange.costRisk, 'none');
  assert.ok(result.skipped.some((item) => item.name === 'enable_workflow'));
});

test('setup github-pages：Pages 已是 Actions 且工作流启用时跳过创建与启用', async () => {
  const { code, result } = await runGithubPlan(
    baseResponses({
      'api repos/o/r/pages': { html_url: 'https://o.github.io/r/', build_type: 'workflow' },
      'api repos/o/r/actions/variables/ENABLE_GITHUB_PAGES': { value: 'true' },
    })
  );
  assert.equal(code, 0);
  assert.equal(result.status, 'ok');
  assert.equal(result.url, 'https://o.github.io/r/');
  assert.deepEqual(
    result.changes.map((change) => change.kind),
    ['install', 'trigger_workflow_run']
  );
  assert.ok(result.skipped.some((item) => item.name === 'create_pages_site'));
  assert.ok(result.skipped.some((item) => item.name === 'enable_workflow'));
});

test('setup github-pages：旧 Pages 来源与禁用工作流列入计划变更', async () => {
  const { code, result } = await runGithubPlan(
    baseResponses({
      'api repos/o/r/pages': { html_url: 'https://o.github.io/r/', build_type: 'legacy' },
      'api repos/o/r/actions/workflows/deploy.yml': {
        id: 1,
        state: 'disabled_manually',
        path: '.github/workflows/deploy.yml',
      },
    })
  );
  assert.equal(code, 0);
  assert.deepEqual(
    result.changes.map((change) => change.kind),
    ['install', 'switch_pages_source', 'enable_workflow', 'trigger_workflow_run']
  );
});

test('setup github-pages：私有仓库标注可见性风险与费用风险', async () => {
  const { code, result } = await runGithubPlan(
    baseResponses({
      'api repos/o/r': {
        full_name: 'o/r',
        visibility: 'private',
        private: true,
        default_branch: 'main',
        permissions: { admin: true, push: true, pull: true },
      },
    })
  );
  assert.equal(code, 0);
  assert.equal(result.status, 'ok');
  assert.ok(result.risks.length >= 2);
  assert.ok(result.risks.some((risk) => risk.includes('账号计划')));
  assert.ok(
    result.changes
      .find((change) => change.kind === 'create_pages_site')
      .costRisk.includes('账号计划')
  );
});

test('setup github-pages：未登录返回 needs_auth 与退出码 3', async () => {
  const { code, result } = await runGithubPlan(
    baseResponses({
      'api user': {
        status: 1,
        stdout: '',
        stderr: 'To get started with GitHub CLI, please run:  gh auth login',
        timedOut: false,
        errorCode: null,
      },
    })
  );
  assert.equal(code, 3);
  assert.equal(result.status, 'needs_auth');
  assert.equal(result.error.code, 'not_authenticated');
  assert.equal(result.steps.find((step) => step.name === 'inspect_github_auth').status, 'failed');
  assert.equal(result.steps.find((step) => step.name === 'inspect_pages').status, 'skipped');
  assert.deepEqual(result.changes, []);
  assert.equal(result.url, null);
});

test('setup github-pages：缺少 gh 命令返回 needs_auth 与退出码 3', async () => {
  const { code, result } = await runGithubPlan(
    baseResponses({
      'api user': {
        status: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        errorCode: 'ENOENT',
      },
    })
  );
  assert.equal(code, 3);
  assert.equal(result.status, 'needs_auth');
  assert.equal(result.error.code, 'gh_missing');
});

test('setup github-pages：仓库权限不足返回 needs_auth 与退出码 3', async () => {
  const forbidden = await runGithubPlan(
    baseResponses({
      'api repos/o/r': {
        status: 1,
        stdout: '',
        stderr: 'gh: Forbidden (HTTP 403)',
        timedOut: false,
        errorCode: null,
      },
    })
  );
  assert.equal(forbidden.code, 3);
  assert.equal(forbidden.result.status, 'needs_auth');
  assert.equal(forbidden.result.error.code, 'permission_denied');

  const readOnly = await runGithubPlan(
    baseResponses({
      'api repos/o/r': {
        full_name: 'o/r',
        visibility: 'public',
        private: false,
        default_branch: 'main',
        permissions: { admin: false, push: false, pull: true },
      },
    })
  );
  assert.equal(readOnly.code, 3);
  assert.equal(readOnly.result.status, 'needs_auth');
  assert.ok(readOnly.result.error.message.includes('写权限'));
});

test('setup github-pages：目标仓库或分支不存在返回退出码 4', async () => {
  const missingRepo = await runGithubPlan(baseResponses({ 'api repos/o/r': null }));
  assert.equal(missingRepo.code, 4);
  assert.equal(missingRepo.result.status, 'target_not_found');
  assert.equal(missingRepo.result.error.code, 'target_not_found');

  const missingBranch = await runGithubPlan(baseResponses({ 'api repos/o/r/branches/main': null }));
  assert.equal(missingBranch.code, 4);
  assert.equal(missingBranch.result.status, 'target_not_found');
  assert.ok(missingBranch.result.error.message.includes('分支 main'));
});

test('setup github-pages：网络失败与限流返回可重试的退出码 5', async () => {
  const network = await runGithubPlan(
    baseResponses({
      'api repos/o/r': {
        status: 1,
        stdout: '',
        stderr: 'dial tcp: lookup api.github.com: no such host',
        timedOut: false,
        errorCode: null,
      },
    })
  );
  assert.equal(network.code, 5);
  assert.equal(network.result.status, 'network_error');
  assert.equal(network.result.retryable, true);
  assert.equal(network.result.error.retryable, true);

  const rateLimit = await runGithubPlan(
    baseResponses({
      'api repos/o/r': {
        status: 1,
        stdout: '',
        stderr: 'gh: HTTP 429: API rate limit exceeded',
        timedOut: false,
        errorCode: null,
      },
    })
  );
  assert.equal(rateLimit.code, 5);
  assert.equal(rateLimit.result.status, 'network_error');
  assert.equal(rateLimit.result.error.code, 'rate_limited');
  assert.equal(rateLimit.result.retryable, true);
});

test('setup github-pages：探测超时返回退出码 7', async () => {
  const { code, result } = await runGithubPlan(
    baseResponses({
      'api repos/o/r': {
        status: null,
        stdout: '',
        stderr: '',
        timedOut: true,
        errorCode: 'ETIMEDOUT',
      },
    })
  );
  assert.equal(code, 7);
  assert.equal(result.status, 'timeout');
  assert.equal(result.retryable, true);
});

test('setup github-pages：同名但不是 MeNav 仓库或缺少工作流时返回冲突与退出码 4', async () => {
  const wrongPackage = await runGithubPlan(
    baseResponses({
      'api repos/o/r/contents/package.json': {
        content: Buffer.from(JSON.stringify({ name: 'blog' })).toString('base64'),
        encoding: 'base64',
      },
    })
  );
  assert.equal(wrongPackage.code, 4);
  assert.equal(wrongPackage.result.status, 'conflict');
  assert.equal(wrongPackage.result.error.code, 'name_conflict');

  const missingWorkflow = await runGithubPlan(
    baseResponses({ 'api repos/o/r/contents/.github/workflows/deploy.yml': null })
  );
  assert.equal(missingWorkflow.code, 4);
  assert.equal(missingWorkflow.result.status, 'conflict');
  assert.equal(missingWorkflow.result.error.code, 'name_conflict');
});

test('setup github-pages：ENABLE_GITHUB_PAGES=false 时返回冲突与退出码 4', async () => {
  const { code, result } = await runGithubPlan(
    baseResponses({ 'api repos/o/r/actions/variables/ENABLE_GITHUB_PAGES': { value: 'false' } })
  );
  assert.equal(code, 4);
  assert.equal(result.status, 'conflict');
  assert.equal(result.error.code, 'pages_disabled');
  assert.equal(result.steps.find((step) => step.name === 'inspect_pages').status, 'skipped');
});

test('setup github-pages：读取 Pages 返回 403 时按权限不足处理而不是当作未创建', async () => {
  const { code, result } = await runGithubPlan(
    baseResponses({
      'api repos/o/r/pages': {
        status: 1,
        stdout: '',
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
        timedOut: false,
        errorCode: null,
      },
    })
  );
  assert.equal(code, 3);
  assert.equal(result.status, 'needs_auth');
  assert.equal(result.error.code, 'permission_denied');
});

test('setup github-pages：--apply 当前返回不支持与退出码 2', async () => {
  const tmp = makeMinimalRepo();
  try {
    const stdout = createCapture();
    const stderr = createCapture();
    const code = await runSetup(['--target', 'github-pages', '--apply', '--json'], {
      repoRoot: tmp,
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: { ...process.env, NO_COLOR: '1' },
    });
    assert.equal(code, 2);
    const result = JSON.parse(stdout.text().trim());
    assert.equal(result.status, 'unsupported');
    assert.equal(result.mode, 'apply');
    assert.equal(result.error.code, 'unsupported_mode');
    assert.ok(result.nextAction.includes('--plan'));
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages：无法确定仓库时返回配置错误与退出码 2', async () => {
  const tmp = makeMinimalRepo();
  const { runGh, calls } = makeGhMock(baseResponses());
  const stdout = createCapture();
  const stderr = createCapture();
  try {
    const code = await runSetup(['--target', 'github-pages', '--plan', '--json'], {
      repoRoot: tmp,
      runGh,
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: { ...process.env, NO_COLOR: '1' },
    });
    assert.equal(code, 2);
    const result = JSON.parse(stdout.text().trim());
    assert.equal(result.status, 'invalid');
    assert.equal(result.error.code, 'missing_repository');
    assert.equal(calls.length, 0, '缺少仓库时不应调用 gh');
  } finally {
    removeDir(tmp);
  }
});

test('setup：敏感值不会出现在 stdout 与 stderr', async () => {
  const envSecret = 'ghp_envSecretValue0123456789abcdef';
  const resultSecret = 'ghp_resultSecretValue0123456789abcdef';
  const adapter = {
    id: 'secret-target',
    supportsPlan: true,
    supportsApply: true,
    async discover() {
      return {
        steps: [{ name: 'inspect', status: 'ok', detail: `token ${resultSecret}` }],
        identity: { repository: 'secret/repo', branch: 'main' },
        git: null,
      };
    },
    async plan(ctx) {
      return {
        result: createResult({
          target: 'secret-target',
          mode: 'plan',
          status: 'ok',
          operationId: ctx.operationId,
          steps: [
            {
              name: 'inspect',
              status: 'ok',
              detail: `Authorization: Bearer ${resultSecret} env=${ctx.env.GH_TOKEN}`,
            },
          ],
          nextAction: `使用 token=${resultSecret} 或 env=${ctx.env.GH_TOKEN}`,
          verification: { status: 'not_run' },
        }),
        exitCode: 0,
      };
    },
  };

  const tmp = makeMinimalRepo();
  try {
    const stdout = createCapture();
    const stderr = createCapture();
    const code = await runSetup(['--target', 'secret-target', '--plan', '--json'], {
      repoRoot: tmp,
      adapters: { 'secret-target': adapter },
      env: { ...process.env, NO_COLOR: '1', GH_TOKEN: envSecret },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    assert.equal(code, 0);
    const output = stdout.text();
    assert.equal(output.includes(envSecret), false);
    assert.equal(output.includes(resultSecret), false);
    assert.equal(stderr.text().includes(envSecret), false);
    assert.ok(output.includes('[REDACTED]'));
    const result = JSON.parse(output.trim());
    assert.equal(result.status, 'ok');
  } finally {
    removeDir(tmp);
  }

  assert.equal(
    redactText(
      `ghp_abcdefghijklmnopqrstuvwxyz0123456789 github_pat_11ABCDEFGHIJKLMNOPQRSTUVWXYZ ` +
        'Authorization: token abcdef token=xyz https://user:pass@example.com/path',
      {}
    ),
    '[REDACTED] [REDACTED] Authorization: token [REDACTED] token=[REDACTED] https://[REDACTED]@example.com/path'
  );
});

test('setup 模拟平台：创建断网失败后重试继续，且只创建一次资源', async () => {
  const tmp = makeMinimalRepo();
  const platform = { resources: [], createCount: 0, failCreate: true, failVerifyOnce: false };
  const adapter = createMockPlatformAdapter(platform);
  const env = { ...process.env, NO_COLOR: '1' };
  try {
    const firstOut = createCapture();
    const firstCode = await runSetup(['--target', 'mock-platform', '--apply', '--json'], {
      repoRoot: tmp,
      adapters: { 'mock-platform': adapter },
      env,
      stdout: firstOut.stream,
      stderr: createCapture().stream,
    });
    assert.equal(firstCode, 5);
    const first = JSON.parse(firstOut.text().trim());
    assert.equal(first.status, 'network_error');
    assert.equal(first.retryable, true);
    assert.equal(platform.createCount, 0);

    platform.failCreate = false;
    const secondOut = createCapture();
    const secondCode = await runSetup(['--target', 'mock-platform', '--apply', '--json'], {
      repoRoot: tmp,
      adapters: { 'mock-platform': adapter },
      env,
      stdout: secondOut.stream,
      stderr: createCapture().stream,
    });
    assert.equal(secondCode, 0);
    const second = JSON.parse(secondOut.text().trim());
    assert.equal(second.status, 'ok');
    assert.equal(second.operationId, first.operationId);
    assert.equal(platform.createCount, 1);
    assert.equal(platform.resources.length, 1);
    assert.equal(second.steps.find((step) => step.name === 'create_resource').status, 'ok');
    const state = JSON.parse(
      fs.readFileSync(path.join(tmp, 'dev', 'setup', 'mock-platform.json'), 'utf8')
    );
    assert.equal(state.resources.length, 1);
  } finally {
    removeDir(tmp);
  }
});

test('setup 模拟平台：创建后核对超时，重跑先查服务端事实并跳过重复创建', async () => {
  const tmp = makeMinimalRepo();
  const platform = { resources: [], createCount: 0, failCreate: false, failVerifyOnce: true };
  const adapter = createMockPlatformAdapter(platform);
  const env = { ...process.env, NO_COLOR: '1' };
  try {
    const firstOut = createCapture();
    const firstCode = await runSetup(['--target', 'mock-platform', '--apply', '--json'], {
      repoRoot: tmp,
      adapters: { 'mock-platform': adapter },
      env,
      stdout: firstOut.stream,
      stderr: createCapture().stream,
    });
    assert.equal(firstCode, 7);
    const first = JSON.parse(firstOut.text().trim());
    assert.equal(first.status, 'timeout');
    assert.equal(first.retryable, true);
    assert.equal(platform.createCount, 1);
    assert.equal(platform.resources.length, 1);

    const secondOut = createCapture();
    const secondCode = await runSetup(['--target', 'mock-platform', '--apply', '--json'], {
      repoRoot: tmp,
      adapters: { 'mock-platform': adapter },
      env,
      stdout: secondOut.stream,
      stderr: createCapture().stream,
    });
    assert.equal(secondCode, 0);
    const second = JSON.parse(secondOut.text().trim());
    assert.equal(second.status, 'ok');
    assert.equal(second.operationId, first.operationId);
    assert.equal(platform.createCount, 1, '重跑不应重复创建资源');
    assert.equal(second.steps.find((step) => step.name === 'create_resource').status, 'skipped');
    assert.ok(second.skipped.some((item) => item.name === 'create_resource'));
    assert.equal(second.verification.status, 'verified');
  } finally {
    removeDir(tmp);
  }
});
