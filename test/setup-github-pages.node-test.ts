const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runSetup } = require('../scripts/lib/setup/engine.cjs');
const { createResult } = require('../scripts/lib/setup/result.cjs');
const { redactText } = require('../scripts/lib/setup/redact.cjs');
const { createMockPlatformAdapter } = require('./helpers/setup-mock-adapter.ts');
const { createGithubPagesMock } = require('./helpers/github-pages-mock.ts');
const {
  repoRoot,
  makeTempDir,
  createCapture,
  removeDir,
} = require('./helpers/setup-test-utils.ts');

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

function networkError(message = 'dial tcp: lookup api.github.com: no such host') {
  return {
    status: 1,
    stdout: '',
    stderr: message,
    timedOut: false,
    errorCode: null,
    signal: null,
  };
}

async function runGithub(mock, extraArgs, options = {}) {
  const tmp = options.tmp || makeMinimalRepo();
  const stdout = createCapture();
  const stderr = createCapture();
  const env = { ...process.env, NO_COLOR: '1', ...(options.env || {}) };
  try {
    const code = await runSetup(
      ['--target', 'github-pages', ...extraArgs, '--json', '--repo', 'o/r', '--branch', 'main'],
      {
        repoRoot: tmp,
        runGh: mock.runGh,
        fetchImpl: mock.fetchImpl,
        browserCheck: mock.browserCheck,
        sleep:
          options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5)))),
        recheckDelayMs: 1,
        verifyRecheckAttempts: options.verifyRecheckAttempts,
        env,
        stdout: stdout.stream,
        stderr: stderr.stream,
      }
    );
    const text = stdout.text().trim();
    let result = null;
    try {
      result = JSON.parse(text);
    } catch {
      result = null;
    }
    return { code, result, stdout: text, stderr: stderr.text(), calls: mock.state.calls, tmp };
  } catch (error) {
    if (!options.tmp) removeDir(tmp);
    throw error;
  }
}

function findStep(result, name) {
  return result.steps.find((step) => step.name === name);
}

test('setup github-pages：只读计划成功时列出资源、可见性、预期变更与授权项', async () => {
  const mock = createGithubPagesMock();
  const { code, result, stdout, stderr, tmp } = await runGithub(mock, ['--plan']);
  try {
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
    assert.ok(
      result.steps.find((step) => step.name === 'inspect_repository').detail.includes('public')
    );
    assert.deepEqual(
      result.changes.map((change) => change.kind),
      ['trigger_workflow_run']
    );
    const trigger = result.changes[0];
    assert.equal(trigger.requiresAuthorization, true);
    assert.equal(trigger.commit, 'a'.repeat(40));
    assert.ok(result.skipped.some((item) => item.name === 'install'));
    assert.ok(result.skipped.some((item) => item.name === 'create_pages_site'));
    assert.ok(result.skipped.some((item) => item.name === 'enable_workflow'));
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages：Pages 已是 Actions 且变量启用时跳过创建与启用', async () => {
  const mock = createGithubPagesMock({ variable: 'true' });
  const { code, result, tmp } = await runGithub(mock, ['--plan']);
  try {
    assert.equal(code, 0);
    assert.equal(result.status, 'ok');
    assert.equal(result.url, 'https://o.github.io/r/');
    assert.deepEqual(
      result.changes.map((change) => change.kind),
      ['trigger_workflow_run']
    );
    assert.ok(result.skipped.some((item) => item.name === 'create_pages_site'));
    assert.ok(result.skipped.some((item) => item.name === 'enable_workflow'));
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages：旧 Pages 来源与禁用工作流列入计划变更', async () => {
  const mock = createGithubPagesMock({
    pages: { html_url: 'https://o.github.io/r/', build_type: 'legacy' },
    workflowState: 'disabled_manually',
  });
  const { code, result, tmp } = await runGithub(mock, ['--plan']);
  try {
    assert.equal(code, 0);
    assert.deepEqual(
      result.changes.map((change) => change.kind),
      ['switch_pages_source', 'enable_workflow', 'trigger_workflow_run']
    );
    const switchChange = result.changes.find((change) => change.kind === 'switch_pages_source');
    assert.equal(switchChange.requiresAdmin, true);
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages：私有仓库与组织仓库标注风险与费用风险', async () => {
  const mock = createGithubPagesMock({
    visibility: 'private',
    ownerType: 'Organization',
    pages: null,
  });
  const { code, result, tmp } = await runGithub(mock, ['--plan']);
  try {
    assert.equal(code, 0);
    assert.equal(result.status, 'ok');
    assert.ok(result.risks.length >= 3);
    assert.ok(result.risks.some((risk) => risk.includes('账号计划')));
    assert.ok(result.risks.some((risk) => risk.includes('组织')));
    assert.ok(
      result.changes
        .find((change) => change.kind === 'create_pages_site')
        .costRisk.includes('账号计划')
    );
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages：未登录或缺少 gh 返回 needs_auth 与退出码 3', async () => {
  const notLoggedIn = createGithubPagesMock({
    user: {
      error: {
        status: 1,
        stdout: '',
        stderr: 'To get started with GitHub CLI, please run:  gh auth login',
        timedOut: false,
        errorCode: null,
        signal: null,
      },
    },
  });
  const auth = await runGithub(notLoggedIn, ['--plan']);
  try {
    assert.equal(auth.code, 3);
    assert.equal(auth.result.status, 'needs_auth');
    assert.equal(auth.result.error.code, 'not_authenticated');
    assert.equal(findStep(auth.result, 'inspect_github_auth').status, 'failed');
    assert.equal(findStep(auth.result, 'inspect_pages').status, 'skipped');
    assert.deepEqual(auth.result.changes, []);
    assert.equal(auth.result.url, null);
  } finally {
    removeDir(auth.tmp);
  }

  const missingGh = createGithubPagesMock({
    user: {
      error: {
        status: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        errorCode: 'ENOENT',
        signal: null,
      },
    },
  });
  const missing = await runGithub(missingGh, ['--plan']);
  try {
    assert.equal(missing.code, 3);
    assert.equal(missing.result.status, 'needs_auth');
    assert.equal(missing.result.error.code, 'gh_missing');
  } finally {
    removeDir(missing.tmp);
  }
});

test('setup github-pages：仓库权限不足返回 needs_auth 与退出码 3', async () => {
  const forbiddenMock = createGithubPagesMock({
    repoInfo: {
      error: {
        status: 1,
        stdout: '',
        stderr: 'gh: Forbidden (HTTP 403)',
        timedOut: false,
        errorCode: null,
        signal: null,
      },
    },
  });
  const forbidden = await runGithub(forbiddenMock, ['--plan']);
  try {
    assert.equal(forbidden.code, 3);
    assert.equal(forbidden.result.status, 'needs_auth');
    assert.equal(forbidden.result.error.code, 'permission_denied');
  } finally {
    removeDir(forbidden.tmp);
  }

  const readOnlyMock = createGithubPagesMock({
    permissions: { admin: false, push: false, pull: true },
  });
  const readOnly = await runGithub(readOnlyMock, ['--plan']);
  try {
    assert.equal(readOnly.code, 3);
    assert.equal(readOnly.result.status, 'needs_auth');
    assert.ok(readOnly.result.error.message.includes('写权限'));
  } finally {
    removeDir(readOnly.tmp);
  }
});

test('setup github-pages：目标仓库或分支不存在返回退出码 4', async () => {
  const missingRepo = await runGithub(createGithubPagesMock({ repoInfo: null }), ['--plan']);
  try {
    assert.equal(missingRepo.code, 4);
    assert.equal(missingRepo.result.status, 'target_not_found');
    assert.equal(missingRepo.result.error.code, 'target_not_found');
  } finally {
    removeDir(missingRepo.tmp);
  }

  const mock = createGithubPagesMock();
  mock.state.branchMissing = true;
  const missingBranch = await runGithub(mock, ['--plan']);
  try {
    assert.equal(missingBranch.code, 4);
    assert.equal(missingBranch.result.status, 'target_not_found');
    assert.ok(missingBranch.result.error.message.includes('分支 main'));
  } finally {
    removeDir(missingBranch.tmp);
  }
});

test('setup github-pages：网络失败与限流返回可重试的退出码 5', async () => {
  const networkMock = createGithubPagesMock({
    repoInfo: { error: networkError() },
  });
  const network = await runGithub(networkMock, ['--plan']);
  try {
    assert.equal(network.code, 5);
    assert.equal(network.result.status, 'network_error');
    assert.equal(network.result.retryable, true);
    assert.equal(network.result.error.retryable, true);
  } finally {
    removeDir(network.tmp);
  }

  const rateMock = createGithubPagesMock({
    repoInfo: {
      error: {
        status: 1,
        stdout: '',
        stderr: 'gh: HTTP 429: API rate limit exceeded',
        timedOut: false,
        errorCode: null,
        signal: null,
      },
    },
  });
  const rate = await runGithub(rateMock, ['--plan']);
  try {
    assert.equal(rate.code, 5);
    assert.equal(rate.result.status, 'network_error');
    assert.equal(rate.result.error.code, 'rate_limited');
    assert.equal(rate.result.retryable, true);
  } finally {
    removeDir(rate.tmp);
  }
});

test('setup github-pages：探测超时返回退出码 7', async () => {
  const mock = createGithubPagesMock({
    repoInfo: {
      error: {
        status: null,
        stdout: '',
        stderr: '',
        timedOut: true,
        errorCode: 'ETIMEDOUT',
        signal: null,
      },
    },
  });
  const { code, result, tmp } = await runGithub(mock, ['--plan']);
  try {
    assert.equal(code, 7);
    assert.equal(result.status, 'timeout');
    assert.equal(result.retryable, true);
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages：同名但不是 MeNav 仓库或缺少工作流时返回冲突与退出码 4', async () => {
  const wrongPackage = createGithubPagesMock({
    packageContent: Buffer.from(JSON.stringify({ name: 'blog' })).toString('base64'),
  });
  const wrong = await runGithub(wrongPackage, ['--plan']);
  try {
    assert.equal(wrong.code, 4);
    assert.equal(wrong.result.status, 'conflict');
    assert.equal(wrong.result.error.code, 'name_conflict');
  } finally {
    removeDir(wrong.tmp);
  }

  const missingWorkflow = createGithubPagesMock({ workflowContent: null });
  const missing = await runGithub(missingWorkflow, ['--plan']);
  try {
    assert.equal(missing.code, 4);
    assert.equal(missing.result.status, 'conflict');
    assert.equal(missing.result.error.code, 'name_conflict');
  } finally {
    removeDir(missing.tmp);
  }
});

test('setup github-pages：ENABLE_GITHUB_PAGES=false 时冲突，--enable-pages 列入计划', async () => {
  const blockedMock = createGithubPagesMock({ variable: 'false' });
  const blocked = await runGithub(blockedMock, ['--plan']);
  try {
    assert.equal(blocked.code, 4);
    assert.equal(blocked.result.status, 'conflict');
    assert.equal(blocked.result.error.code, 'pages_disabled');
    assert.equal(findStep(blocked.result, 'inspect_pages').status, 'skipped');
  } finally {
    removeDir(blocked.tmp);
  }

  const allowedMock = createGithubPagesMock({ variable: 'false' });
  const allowed = await runGithub(allowedMock, ['--plan', '--enable-pages']);
  try {
    assert.equal(allowed.code, 0);
    assert.equal(allowed.result.status, 'ok');
    assert.ok(allowed.result.changes.some((change) => change.kind === 'enable_pages_variable'));
  } finally {
    removeDir(allowed.tmp);
  }
});

test('setup github-pages：读取 Pages 返回 403 时按权限不足处理而不是当作未创建', async () => {
  const mock = createGithubPagesMock();
  mock.state.pagesError = {
    status: 1,
    stdout: '',
    stderr: 'gh: Resource not accessible by integration (HTTP 403)',
    timedOut: false,
    errorCode: null,
    signal: null,
  };
  const { code, result, tmp } = await runGithub(mock, ['--plan']);
  try {
    assert.equal(code, 3);
    assert.equal(result.status, 'needs_auth');
    assert.equal(result.error.code, 'permission_denied');
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages：无法确定仓库时返回配置错误与退出码 2', async () => {
  const tmp = makeMinimalRepo();
  const mock = createGithubPagesMock();
  const stdout = createCapture();
  const stderr = createCapture();
  try {
    const code = await runSetup(['--target', 'github-pages', '--plan', '--json'], {
      repoRoot: tmp,
      runGh: mock.runGh,
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: { ...process.env, NO_COLOR: '1' },
    });
    assert.equal(code, 2);
    const result = JSON.parse(stdout.text().trim());
    assert.equal(result.status, 'invalid');
    assert.equal(result.error.code, 'missing_repository');
    assert.equal(mock.state.calls.length, 0, '缺少仓库时不应调用 gh');
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages：参数错误返回退出码 2，帮助包含新参数', async () => {
  const tmp = makeMinimalRepo();
  try {
    const badPoll = await runSetup(
      ['--target', 'github-pages', '--plan', '--json', '--poll-interval', '0'],
      {
        repoRoot: tmp,
        stdout: createCapture().stream,
        stderr: createCapture().stream,
        env: { ...process.env, NO_COLOR: '1' },
      }
    );
    assert.equal(badPoll, 2);

    const localEnable = await runSetup(
      ['--target', 'local', '--plan', '--json', '--enable-pages'],
      {
        repoRoot: tmp,
        stdout: createCapture().stream,
        stderr: createCapture().stream,
        env: { ...process.env, NO_COLOR: '1' },
      }
    );
    assert.equal(localEnable, 2);

    const helpOut = createCapture();
    const help = await runSetup(['--help'], {
      repoRoot: tmp,
      stdout: helpOut.stream,
      stderr: createCapture().stream,
      env: { ...process.env, NO_COLOR: '1' },
    });
    assert.equal(help, 0);
    assert.ok(helpOut.text().includes('--wait-timeout'));
    assert.ok(helpOut.text().includes('--enable-pages'));
    assert.ok(helpOut.text().includes('--page'));
    assert.ok(helpOut.text().includes('--query'));

    const badPage = await runSetup(
      ['--target', 'github-pages', '--plan', '--json', '--page', '../x'],
      {
        repoRoot: tmp,
        stdout: createCapture().stream,
        stderr: createCapture().stream,
        env: { ...process.env, NO_COLOR: '1' },
      }
    );
    assert.equal(badPage, 2);
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：按指定页面与搜索词核验自定义站', async () => {
  const mock = createGithubPagesMock({ runBehavior: { statuses: ['completed'] } });
  const { code, result, tmp } = await runGithub(
    mock,
    ['--apply', '--page', 'bookmarks', '--query', '示例'],
    {}
  );
  try {
    assert.equal(code, 0, result && result.error && result.error.message);
    const searchCheck = result.verification.checks.find((check) => check.name === 'search');
    assert.equal(searchCheck.status, 'ok');
    assert.ok(searchCheck.detail.includes('示例书签'));
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：首发创建 Pages、启用工作流、触发并核验站点', async () => {
  const mock = createGithubPagesMock({
    pages: null,
    workflowState: 'disabled_manually',
    runBehavior: { statuses: ['queued', 'in_progress', 'completed'] },
  });
  const tmp = makeMinimalRepo();
  try {
    const first = await runGithub(mock, ['--apply'], { tmp });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.result.mode, 'apply');
    assert.equal(first.result.status, 'ok');
    assert.equal(first.result.built, true);
    assert.equal(first.result.deployed, true);
    assert.equal(first.result.url, mock.baseUrl);
    assert.equal(first.result.verification.status, 'verified');
    assert.deepEqual(
      first.result.changes.map((change) => change.kind),
      ['create_pages_site', 'enable_workflow', 'trigger_workflow_run']
    );
    assert.ok(first.calls.some((call) => call.includes('api --method POST repos/o/r/pages')));
    assert.ok(
      first.calls.some((call) =>
        call.includes('api --method PUT repos/o/r/actions/workflows/1/enable')
      )
    );
    assert.ok(
      first.calls.some((call) =>
        call.startsWith('workflow run 1 --repo o/r --ref main -f tracking_id=')
      )
    );
    for (const name of [
      'configure_pages',
      'enable_workflow',
      'inspect_trigger_target',
      'trigger_workflow_run',
      'locate_workflow_run',
      'wait_workflow_run',
      'inspect_run_jobs',
      'resolve_deploy_url',
      'verify_site',
    ]) {
      assert.equal(findStep(first.result, name).status, 'ok', name);
    }
    const sourceCheck = first.result.verification.checks.find(
      (check) => check.name === 'source_commit'
    );
    assert.equal(sourceCheck.status, 'ok');
    assert.equal(mock.state.runs.length, 1);
    const state = JSON.parse(
      fs.readFileSync(path.join(tmp, 'dev', 'setup', 'github-pages.json'), 'utf8')
    );
    assert.ok(state.resources.some((item) => item.kind === 'workflow_run'));
    assert.ok(state.resources.some((item) => item.kind === 'pages_site'));

    const second = await runGithub(mock, ['--apply'], { tmp });
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.result.status, 'ok');
    assert.equal(second.result.operationId, first.result.operationId);
    assert.equal(mock.state.runs.length, 1, '重跑不应重复触发工作流');
    assert.equal(findStep(second.result, 'trigger_workflow_run').status, 'skipped');
    assert.equal(findStep(second.result, 'wait_workflow_run').status, 'skipped');
    assert.ok(second.result.skipped.some((item) => item.name === 'trigger_workflow_run'));
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：触发断网后重跑成功，创建响应丢失后按服务端事实跳过创建', async () => {
  const dispatchMock = createGithubPagesMock();
  dispatchMock.state.failures.push({
    match: 'workflow run',
    times: 1,
    response: networkError(),
  });
  const first = await runGithub(dispatchMock, ['--apply']);
  try {
    assert.equal(first.code, 5);
    assert.equal(first.result.status, 'network_error');
    assert.equal(first.result.retryable, true);
    assert.equal(dispatchMock.state.runs.length, 0);
  } finally {
    removeDir(first.tmp);
  }
  const second = await runGithub(dispatchMock, ['--apply']);
  try {
    assert.equal(second.code, 0, second.stderr);
    assert.equal(dispatchMock.state.runs.length, 1);
  } finally {
    removeDir(second.tmp);
  }

  const pagesMock = createGithubPagesMock({ pages: null });
  pagesMock.state.failures.push({
    match: 'api --method POST repos/o/r/pages',
    method: 'POST',
    times: 1,
    response: networkError(),
    after: () => {
      pagesMock.state.pages = { html_url: pagesMock.baseUrl, build_type: 'workflow' };
    },
  });
  const lost = await runGithub(pagesMock, ['--apply']);
  try {
    assert.equal(lost.code, 5);
    assert.equal(lost.result.status, 'network_error');
    assert.equal(lost.result.deployed, false);
  } finally {
    removeDir(lost.tmp);
  }
  const recovered = await runGithub(pagesMock, ['--apply']);
  try {
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.equal(findStep(recovered.result, 'configure_pages').status, 'skipped');
    assert.equal(pagesMock.state.runs.length, 1);
  } finally {
    removeDir(recovered.tmp);
  }
});

test('setup github-pages apply：错误分支与提交不一致返回冲突且不报上线', async () => {
  const wrongBranchMock = createGithubPagesMock({
    runBehavior: { statuses: ['completed'], headBranch: 'feature' },
  });
  const wrongBranch = await runGithub(wrongBranchMock, ['--apply']);
  try {
    assert.equal(wrongBranch.code, 4);
    assert.equal(wrongBranch.result.status, 'conflict');
    assert.equal(wrongBranch.result.error.code, 'wrong_branch');
    assert.equal(wrongBranch.result.deployed, false);
  } finally {
    removeDir(wrongBranch.tmp);
  }

  const wrongCommitMock = createGithubPagesMock({
    runBehavior: { statuses: ['completed'], headSha: 'c'.repeat(40) },
  });
  const wrongCommit = await runGithub(wrongCommitMock, ['--apply']);
  try {
    assert.equal(wrongCommit.code, 4);
    assert.equal(wrongCommit.result.status, 'conflict');
    assert.equal(wrongCommit.result.error.code, 'commit_mismatch');
    assert.equal(wrongCommit.result.deployed, false);
  } finally {
    removeDir(wrongCommit.tmp);
  }
});

test('setup github-pages apply：ENABLE_GITHUB_PAGES=false 需显式启用，跳过 deploy 不报上线', async () => {
  const blockedMock = createGithubPagesMock({ variable: 'false' });
  const blocked = await runGithub(blockedMock, ['--apply']);
  try {
    assert.equal(blocked.code, 4);
    assert.equal(blocked.result.error.code, 'pages_disabled');
    assert.equal(blockedMock.state.runs.length, 0);
    assert.equal(
      blocked.calls.some((call) => call.startsWith('workflow run')),
      false
    );
  } finally {
    removeDir(blocked.tmp);
  }

  const skippedDeployMock = createGithubPagesMock({
    variable: 'false',
    runBehavior: { statuses: ['completed'], deployJob: false },
  });
  const skipped = await runGithub(skippedDeployMock, ['--apply', '--enable-pages']);
  try {
    assert.equal(skipped.code, 5);
    assert.equal(skipped.result.status, 'failed');
    assert.equal(skipped.result.error.code, 'deploy_job_not_run');
    assert.equal(skipped.result.built, true);
    assert.equal(skipped.result.deployed, false);
    assert.ok(
      skipped.calls.some((call) =>
        call.includes('api --method PATCH repos/o/r/actions/variables/ENABLE_GITHUB_PAGES')
      )
    );
    assert.equal(skippedDeployMock.state.variable, 'true');
  } finally {
    removeDir(skipped.tmp);
  }

  const enabledMock = createGithubPagesMock({
    variable: 'false',
    runBehavior: { statuses: ['completed'] },
  });
  const enabled = await runGithub(enabledMock, ['--apply', '--enable-pages']);
  try {
    assert.equal(enabled.code, 0, enabled.stderr);
    assert.equal(enabled.result.status, 'ok');
    assert.ok(enabled.result.changes.some((change) => change.kind === 'enable_pages_variable'));
  } finally {
    removeDir(enabled.tmp);
  }
});

test('setup github-pages apply：缺少 admin 权限或 Pages 写入 403 时返回 needs_auth', async () => {
  const noAdminMock = createGithubPagesMock({
    pages: null,
    permissions: { admin: false, push: true, pull: true },
  });
  const noAdmin = await runGithub(noAdminMock, ['--apply']);
  try {
    assert.equal(noAdmin.code, 3);
    assert.equal(noAdmin.result.status, 'needs_auth');
    assert.equal(noAdmin.result.error.code, 'permission_denied');
    assert.equal(
      noAdmin.calls.some((call) => call.includes('api --method POST repos/o/r/pages')),
      false
    );
  } finally {
    removeDir(noAdmin.tmp);
  }

  const forbiddenMock = createGithubPagesMock({ pages: null });
  forbiddenMock.state.pagesWriteError = {
    status: 1,
    stdout: '',
    stderr: 'gh: Resource not accessible by integration (HTTP 403)',
    timedOut: false,
    errorCode: null,
    signal: null,
  };
  const forbidden = await runGithub(forbiddenMock, ['--apply']);
  try {
    assert.equal(forbidden.code, 3);
    assert.equal(forbidden.result.status, 'needs_auth');
    assert.equal(forbidden.result.error.code, 'permission_denied');
    assert.equal(forbiddenMock.state.runs.length, 0);
  } finally {
    removeDir(forbidden.tmp);
  }
});

test('setup github-pages apply：运行被取消返回失败且不报上线', async () => {
  const mock = createGithubPagesMock({
    runBehavior: { statuses: ['queued', 'in_progress', 'completed'], conclusion: 'cancelled' },
  });
  const { code, result, tmp } = await runGithub(mock, ['--apply']);
  try {
    assert.equal(code, 5);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, 'run_cancelled');
    assert.equal(result.deployed, false);
    assert.equal(result.built, false);
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：等待超时后重跑继续同一 run 不重复触发', async () => {
  const mock = createGithubPagesMock({
    runBehavior: { statuses: ['queued', 'in_progress'] },
  });
  const tmp = makeMinimalRepo();
  try {
    const first = await runGithub(
      mock,
      ['--apply', '--wait-timeout', '80', '--poll-interval', '10'],
      { tmp }
    );
    assert.equal(first.code, 7);
    assert.equal(first.result.status, 'timeout');
    assert.equal(first.result.error.code, 'run_wait_timeout');
    assert.equal(mock.state.runs.length, 1);
    const run = mock.state.runs[0];
    run._statuses = ['queued', 'completed'];
    run._index = 0;
    run.status = 'queued';
    run.conclusion = null;
    run._conclusion = 'success';

    const second = await runGithub(
      mock,
      ['--apply', '--wait-timeout', '2000', '--poll-interval', '10'],
      { tmp }
    );
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.result.status, 'ok');
    assert.equal(mock.state.runs.length, 1, '续跑不应重复触发');
    assert.equal(findStep(second.result, 'trigger_workflow_run').status, 'skipped');
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：轮询临时网络错误后继续等待', async () => {
  const mock = createGithubPagesMock({
    runBehavior: { statuses: ['queued', 'completed'] },
  });
  mock.state.failures.push({
    match: /actions\/runs\/100$/,
    method: 'GET',
    times: 1,
    response: networkError(),
  });
  const { code, result, calls, tmp } = await runGithub(
    mock,
    ['--apply', '--poll-interval', '10'],
    {}
  );
  try {
    assert.equal(code, 0);
    assert.equal(result.status, 'ok');
    assert.ok(calls.filter((call) => /actions\/runs\/100$/.test(call)).length >= 2);
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：旧运行不被当作本次触发，按 run ID 关联', async () => {
  const oldRun = {
    id: 50,
    display_title: 'Build and Deploy Site · old',
    head_branch: 'main',
    head_sha: 'a'.repeat(40),
    status: 'completed',
    conclusion: 'success',
    event: 'workflow_dispatch',
  };
  const mock = createGithubPagesMock({
    runs: [oldRun],
    runBehavior: { statuses: ['completed'] },
  });
  const { code, result, calls, tmp } = await runGithub(mock, ['--apply']);
  try {
    assert.equal(code, 0, result && result.error && result.error.message);
    assert.equal(mock.state.runs.length, 2);
    assert.ok(findStep(result, 'locate_workflow_run').detail.includes('#100'));
    assert.ok(calls.some((call) => call.includes('tracking_id=')));
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：旧版工作流无追踪标识时按触发前后运行列表关联', async () => {
  const oldRun = {
    id: 50,
    display_title: 'Build and Deploy Site · main',
    head_branch: 'main',
    head_sha: 'a'.repeat(40),
    status: 'completed',
    conclusion: 'success',
    event: 'workflow_dispatch',
  };
  const legacyWorkflow = Buffer.from(
    'name: Build and Deploy Site\non:\n  workflow_dispatch:\n'
  ).toString('base64');
  const mock = createGithubPagesMock({
    runs: [oldRun],
    workflowContent: legacyWorkflow,
    runBehavior: { statuses: ['completed'] },
  });
  const { code, result, calls, tmp } = await runGithub(mock, ['--apply']);
  try {
    assert.equal(code, 0, result && result.error && result.error.message);
    assert.equal(mock.state.runs.length, 2);
    assert.equal(
      calls.some((call) => call.includes('-f tracking_id=')),
      false
    );
    assert.ok(findStep(result, 'locate_workflow_run').detail.includes('#100'));
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：旧版工作流查找超时后按记录列表续找同一运行', async () => {
  const legacyWorkflow = Buffer.from(
    'name: Build and Deploy Site\non:\n  workflow_dispatch:\n'
  ).toString('base64');
  const mock = createGithubPagesMock({
    workflowContent: legacyWorkflow,
    runBehavior: { statuses: ['completed'], dropDispatch: true },
  });
  const tmp = makeMinimalRepo();
  try {
    const first = await runGithub(
      mock,
      ['--apply', '--wait-timeout', '60', '--poll-interval', '10'],
      { tmp }
    );
    assert.equal(first.code, 7);
    assert.equal(first.result.error.code, 'run_locate_timeout');
    assert.equal(mock.state.runs.length, 0);

    mock.state.runBehavior.dropDispatch = false;
    mock.state.runs.push({
      id: 101,
      display_title: 'Build and Deploy Site · main',
      head_branch: 'main',
      head_sha: 'a'.repeat(40),
      status: 'completed',
      conclusion: 'success',
      event: 'workflow_dispatch',
      _statuses: ['completed'],
      _index: 0,
      _conclusion: 'success',
    });
    const dispatchCallsBefore = mock.state.calls.filter((call) =>
      call.startsWith('workflow run')
    ).length;
    const second = await runGithub(mock, ['--apply'], { tmp });
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.result.status, 'ok');
    assert.equal(
      mock.state.calls.filter((call) => call.startsWith('workflow run')).length,
      dispatchCallsBefore,
      '续找不应重复触发'
    );
    assert.equal(findStep(second.result, 'trigger_workflow_run').status, 'skipped');
    assert.ok(findStep(second.result, 'trigger_workflow_run').detail.includes('#101'));
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：过期产物与书签机器人提交的区分', async () => {
  const staleMock = createGithubPagesMock({
    site: { commit: 'b'.repeat(40) },
    runBehavior: { statuses: ['completed'] },
  });
  const stale = await runGithub(staleMock, ['--apply']);
  try {
    assert.equal(stale.code, 6);
    assert.equal(stale.result.status, 'verification_failed');
    assert.equal(stale.result.error.code, 'stale_artifact');
    assert.equal(stale.result.deployed, true);
    const sourceCheck = stale.result.verification.checks.find(
      (check) => check.name === 'source_commit'
    );
    assert.equal(sourceCheck.status, 'failed');
    assert.ok(sourceCheck.detail.includes('不一致'));
  } finally {
    removeDir(stale.tmp);
  }

  const botMock = createGithubPagesMock({
    site: { commit: 'b'.repeat(40) },
    runBehavior: { statuses: ['completed'] },
    compare: {
      status: 'ahead',
      ahead_by: 1,
      commits: [
        {
          sha: 'b'.repeat(40),
          author: { login: 'github-actions[bot]' },
          commit: { author: { name: 'github-actions[bot]' } },
        },
      ],
    },
  });
  const bot = await runGithub(botMock, ['--apply']);
  try {
    assert.equal(bot.code, 0, bot.stderr);
    assert.equal(bot.result.status, 'ok');
    const sourceCheck = bot.result.verification.checks.find(
      (check) => check.name === 'source_commit'
    );
    assert.equal(sourceCheck.status, 'ok');
    assert.ok(sourceCheck.detail.includes('机器人'));
  } finally {
    removeDir(bot.tmp);
  }
});

test('setup github-pages apply：缺少版本清单导致核验失败', async () => {
  const mock = createGithubPagesMock({
    site: { manifest: null },
    runBehavior: { statuses: ['completed'] },
  });
  const { code, result, tmp } = await runGithub(mock, ['--apply']);
  try {
    assert.equal(code, 6);
    assert.equal(result.status, 'verification_failed');
    assert.equal(result.deployed, true);
    assert.equal(result.error.code, 'missing_build_manifest');
    const manifestCheck = result.verification.checks.find(
      (check) => check.name === 'build_manifest'
    );
    assert.equal(manifestCheck.status, 'failed');
  } finally {
    removeDir(tmp);
  }
});

test('setup github-pages apply：优先使用 deploy 作业输出的地址', async () => {
  const mock = createGithubPagesMock({
    pages: { html_url: 'https://old.example/', build_type: 'workflow' },
    runBehavior: { statuses: ['completed'], deployUrl: 'https://o.github.io/r/' },
  });
  const { code, result, tmp } = await runGithub(mock, ['--apply']);
  try {
    assert.equal(code, 0, result && result.error && result.error.message);
    assert.equal(result.url, 'https://o.github.io/r/');
    assert.equal(findStep(result, 'resolve_deploy_url').detail, 'https://o.github.io/r/');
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
