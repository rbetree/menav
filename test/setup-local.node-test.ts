const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runSetup } = require('../scripts/lib/setup/engine.cjs');
const { createLocalAdapter } = require('../scripts/lib/setup/local-adapter.cjs');
const {
  repoRoot,
  makeTempDir,
  copyRepo,
  linkNodeModules,
  snapshotTree,
  createCapture,
  runSetupCli,
  startSetupProcess,
  getFreePort,
  waitFor,
  waitForExit,
  removeDir,
} = require('./helpers/setup-test-utils.ts');

const KEY_PACKAGES = ['esbuild', 'astro', 'typescript', 'js-yaml', 'zod'];

function prepareUserConfig(tmp) {
  fs.cpSync(path.join(tmp, 'config', '_default'), path.join(tmp, 'config', 'user'), {
    recursive: true,
  });
  const sitePath = path.join(tmp, 'config', 'user', 'site.yml');
  fs.appendFileSync(sitePath, '\n# 用户自定义保留测试\n');
  return snapshotTree(path.join(tmp, 'config', 'user'));
}

function createMockLocalDeps(options) {
  const calls = [];
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));

  const writeValidNodeModules = (cwd) => {
    const nodeModules = path.join(cwd, 'node_modules');
    fs.mkdirSync(nodeModules, { recursive: true });
    fs.writeFileSync(
      path.join(nodeModules, '.package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: {} })
    );
    KEY_PACKAGES.forEach((name) => {
      const dir = path.join(nodeModules, name);
      fs.mkdirSync(dir, { recursive: true });
      const lockEntry = lock.packages && lock.packages[`node_modules/${name}`];
      const version = lockEntry && lockEntry.version ? lockEntry.version : '0.0.0';
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
    });
  };

  const runStreaming = async (command, args, runOptions) => {
    calls.push({ command, args });
    const cwd = runOptions.cwd;
    if (args.includes('ci')) {
      if (options.failInstall) {
        // 模拟安装中断：留下不完整的 node_modules
        fs.mkdirSync(path.join(cwd, 'node_modules'), { recursive: true });
        fs.writeFileSync(path.join(cwd, 'node_modules', 'partial.txt'), 'partial');
        return { code: 1, signal: null, timedOut: false, errorCode: null, errorMessage: null };
      }
      writeValidNodeModules(cwd);
      return { code: 0, signal: null, timedOut: false, errorCode: null, errorMessage: null };
    }
    if (args.some((arg) => String(arg).endsWith('build.ts'))) {
      const dist = path.join(cwd, 'dist');
      fs.mkdirSync(dist, { recursive: true });
      ['index.html', '404.html', 'search-index.json', 'build-record.json'].forEach((name) => {
        fs.writeFileSync(path.join(dist, name), '{}\n');
      });
      return { code: 0, signal: null, timedOut: false, errorCode: null, errorMessage: null };
    }
    return { code: 1, signal: null, timedOut: false, errorCode: null, errorMessage: null };
  };

  return { runStreaming, calls };
}

test('setup local：无依赖副本用纯 Node 入口输出只读计划，且不写入任何文件', () => {
  const tmp = makeTempDir('menav-setup-plan-');
  try {
    copyRepo(tmp);
    assert.equal(fs.existsSync(path.join(tmp, 'node_modules')), false);

    const before = snapshotTree(tmp);
    const result = runSetupCli(tmp, ['--target', 'local', '--plan', '--json']);
    const after = snapshotTree(tmp);

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(after, before, '只读计划不应创建或修改任何文件');

    const trimmed = result.stdout.trim();
    assert.ok(trimmed.startsWith('{') && trimmed.endsWith('}'));
    assert.equal(trimmed.split('\n').length, 1, 'stdout 应只有一个 JSON 对象');
    const plan = JSON.parse(trimmed);
    assert.equal(plan.schemaVersion, 1);
    assert.equal(plan.target, 'local');
    assert.equal(plan.mode, 'plan');
    assert.equal(plan.action, 'preview');
    assert.equal(plan.status, 'ok');
    assert.equal(plan.url, null);
    assert.equal(plan.built, false);
    assert.equal(plan.deployed, false);
    assert.deepEqual(plan.verification, { status: 'not_run' });
    assert.equal(plan.steps.find((step) => step.name === 'inspect_dependencies').status, 'missing');
    const installChange = plan.changes.find((change) => change.kind === 'install');
    assert.equal(installChange.command, 'npm ci');
    assert.ok(plan.changes.some((change) => change.kind === 'build'));
    assert.ok(plan.changes.some((change) => change.kind === 'preview'));
    assert.equal(fs.existsSync(path.join(tmp, 'dev')), false);
  } finally {
    removeDir(tmp);
  }
});

test('setup local：--plan --build 只列出构建变更', () => {
  const tmp = makeTempDir('menav-setup-plan-build-');
  try {
    copyRepo(tmp);
    const result = runSetupCli(tmp, ['--target', 'local', '--plan', '--build', '--json']);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const plan = JSON.parse(result.stdout.trim());
    assert.equal(plan.action, 'build');
    assert.equal(plan.status, 'ok');
    assert.deepEqual(
      plan.changes.map((change) => change.kind),
      ['install', 'build']
    );
  } finally {
    removeDir(tmp);
  }
});

test('setup local：--build 使用已有依赖、重复执行沿用构建并保留 config/user', () => {
  const tmp = makeTempDir('menav-setup-build-');
  try {
    copyRepo(tmp);
    linkNodeModules(tmp);
    const userConfigBefore = prepareUserConfig(tmp);

    const first = runSetupCli(tmp, ['--target', 'local', '--build', '--json']);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstResult = JSON.parse(first.stdout.trim());
    assert.equal(firstResult.status, 'ok');
    assert.equal(firstResult.action, 'build');
    assert.equal(firstResult.built, true);
    assert.equal(firstResult.deployed, false);
    assert.equal(firstResult.steps.find((step) => step.name === 'install').status, 'skipped');
    assert.equal(firstResult.steps.find((step) => step.name === 'build').status, 'ok');
    ['index.html', '404.html', 'search-index.json', 'build-record.json'].forEach((name) => {
      assert.ok(fs.existsSync(path.join(tmp, 'dist', name)), `缺少 dist/${name}`);
    });
    assert.deepEqual(
      snapshotTree(path.join(tmp, 'config', 'user')),
      userConfigBefore,
      '首次构建不应修改 config/user'
    );

    const second = runSetupCli(tmp, ['--target', 'local', '--build', '--json']);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const secondResult = JSON.parse(second.stdout.trim());
    assert.equal(secondResult.status, 'ok');
    assert.equal(secondResult.built, true);
    assert.equal(secondResult.operationId, firstResult.operationId);
    assert.equal(secondResult.steps.find((step) => step.name === 'build').status, 'skipped');
    assert.ok(
      secondResult.skipped.some((item) => item.name === 'build'),
      '重复执行应跳过未变化的构建'
    );
    assert.deepEqual(
      snapshotTree(path.join(tmp, 'config', 'user')),
      userConfigBefore,
      '重复执行不应修改 config/user'
    );
  } finally {
    removeDir(tmp);
  }
});

test('setup local：node_modules 不完整时停止且不自动清空', () => {
  const tmp = makeTempDir('menav-setup-incomplete-');
  try {
    copyRepo(tmp);
    fs.mkdirSync(path.join(tmp, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', 'keep.txt'), 'keep');

    const plan = runSetupCli(tmp, ['--target', 'local', '--plan', '--json']);
    assert.equal(plan.status, 5);
    const planResult = JSON.parse(plan.stdout.trim());
    assert.equal(planResult.status, 'failed');
    assert.equal(planResult.error.code, 'dependencies_incomplete');
    assert.equal(
      planResult.steps.find((step) => step.name === 'inspect_dependencies').status,
      'incomplete'
    );
    assert.equal(fs.readFileSync(path.join(tmp, 'node_modules', 'keep.txt'), 'utf8'), 'keep');

    const build = runSetupCli(tmp, ['--target', 'local', '--build', '--json']);
    assert.equal(build.status, 5);
    assert.equal(fs.readFileSync(path.join(tmp, 'node_modules', 'keep.txt'), 'utf8'), 'keep');
    assert.equal(fs.existsSync(path.join(tmp, 'dist')), false);
  } finally {
    removeDir(tmp);
  }
});

test('setup local：安装失败留下状态，重试时继续安装并完成构建', async () => {
  const tmp = makeTempDir('menav-setup-resume-');
  try {
    copyRepo(tmp);
    const options = { failInstall: true };
    const deps = createMockLocalDeps(options);
    const adapter = createLocalAdapter(deps);
    const env = { ...process.env, NO_COLOR: '1' };

    const firstOut = createCapture();
    const firstErr = createCapture();
    const firstCode = await runSetup(['--target', 'local', '--build', '--json'], {
      repoRoot: tmp,
      adapters: { local: adapter },
      env,
      stdout: firstOut.stream,
      stderr: firstErr.stream,
    });
    assert.equal(firstCode, 5);
    const firstResult = JSON.parse(firstOut.text().trim());
    assert.equal(firstResult.status, 'failed');
    assert.equal(firstResult.error.code, 'install_failed');
    assert.equal(firstResult.retryable, true);
    assert.ok(fs.existsSync(path.join(tmp, 'node_modules', 'partial.txt')));
    const stateAfterFailure = JSON.parse(
      fs.readFileSync(path.join(tmp, 'dev', 'setup', 'local.json'), 'utf8')
    );
    assert.equal(stateAfterFailure.steps.find((step) => step.name === 'install').status, 'failed');

    options.failInstall = false;
    const secondOut = createCapture();
    const secondErr = createCapture();
    const secondCode = await runSetup(['--target', 'local', '--build', '--json'], {
      repoRoot: tmp,
      adapters: { local: adapter },
      env,
      stdout: secondOut.stream,
      stderr: secondErr.stream,
    });
    assert.equal(secondCode, 0, secondErr.text());
    const secondResult = JSON.parse(secondOut.text().trim());
    assert.equal(secondResult.status, 'ok');
    assert.equal(secondResult.built, true);
    assert.equal(secondResult.operationId, firstResult.operationId);
    assert.equal(secondResult.steps.find((step) => step.name === 'install').status, 'ok');
    assert.equal(deps.calls.filter((call) => call.args.includes('ci')).length, 2);
    assert.ok(
      secondResult.changes.some((change) => change.kind === 'install'),
      '重试应记录已完成的安装'
    );
  } finally {
    removeDir(tmp);
  }
});

test('setup local：预览就绪输出单个 JSON，关闭标准输入停止后可重新启动', async () => {
  const tmp = makeTempDir('menav-setup-preview-');
  try {
    copyRepo(tmp);
    linkNodeModules(tmp);
    const userConfigBefore = prepareUserConfig(tmp);

    const port1 = await getFreePort();
    const run1 = startSetupProcess(tmp, ['--target', 'local', '--json', '--port', String(port1)]);
    try {
      await waitFor(() => run1.stdout.includes('\n'), 90000);
    } catch (error) {
      run1.child.kill();
      throw new Error(`${error.message}\nstderr: ${run1.stderr}`);
    }
    const ready1 = JSON.parse(run1.stdout.trim());
    assert.equal(ready1.status, 'ready');
    assert.equal(ready1.action, 'preview');
    assert.equal(ready1.url, `http://localhost:${port1}`);
    assert.equal(ready1.built, true);
    assert.equal(ready1.deployed, false);
    assert.equal(run1.stdout.trim().split('\n').length, 1, 'stdout 应只有一个 JSON 对象');
    assert.ok(run1.stderr.includes('dev:offline'), '子进程日志应转发到 stderr');

    run1.child.stdin.end();
    const exit1 = await waitForExit(run1.child, 15000);
    assert.equal(exit1, 0, run1.stderr);
    assert.deepEqual(snapshotTree(path.join(tmp, 'config', 'user')), userConfigBefore);

    const port2 = await getFreePort();
    const run2 = startSetupProcess(tmp, ['--target', 'local', '--json', '--port', String(port2)]);
    try {
      await waitFor(() => run2.stdout.includes('\n'), 90000);
    } catch (error) {
      run2.child.kill();
      throw new Error(`${error.message}\nstderr: ${run2.stderr}`);
    }
    const ready2 = JSON.parse(run2.stdout.trim());
    assert.equal(ready2.status, 'ready');
    assert.equal(ready2.url, `http://localhost:${port2}`);
    assert.equal(ready2.operationId, ready1.operationId);
    assert.deepEqual(snapshotTree(path.join(tmp, 'config', 'user')), userConfigBefore);

    run2.child.stdin.end();
    const exit2 = await waitForExit(run2.child, 15000);
    assert.equal(exit2, 0, run2.stderr);
  } finally {
    removeDir(tmp);
  }
});

test('setup local：参数错误与未知目标返回退出码 2 且输出可解析', () => {
  const tmp = makeTempDir('menav-setup-args-');
  try {
    copyRepo(tmp);

    const missingTarget = runSetupCli(tmp, ['--plan', '--json']);
    assert.equal(missingTarget.status, 2);
    const missingResult = JSON.parse(missingTarget.stdout.trim());
    assert.equal(missingResult.status, 'invalid');
    assert.equal(missingResult.error.code, 'invalid_arguments');

    const badPort = runSetupCli(tmp, ['--target', 'local', '--port', 'abc', '--json']);
    assert.equal(badPort.status, 2);
    assert.equal(JSON.parse(badPort.stdout.trim()).status, 'invalid');

    const conflictMode = runSetupCli(tmp, ['--target', 'local', '--plan', '--apply', '--json']);
    assert.equal(conflictMode.status, 2);

    const unknownTarget = runSetupCli(tmp, ['--target', 'nope', '--plan', '--json']);
    assert.equal(unknownTarget.status, 2);
    const unknownResult = JSON.parse(unknownTarget.stdout.trim());
    assert.equal(unknownResult.status, 'invalid');
    assert.equal(unknownResult.error.code, 'unknown_target');

    const help = runSetupCli(tmp, ['--help']);
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes('--target'));
  } finally {
    removeDir(tmp);
  }
});
