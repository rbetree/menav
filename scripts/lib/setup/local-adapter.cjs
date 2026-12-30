'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { EXIT_CODES, exitCodeForStatus } = require('./exit-codes.cjs');
const { createResult } = require('./result.cjs');
const { discoverCommon, checkDependencies } = require('./discover.cjs');
const { npmInvocation, runStreaming } = require('./process.cjs');

const BUILD_ARTIFACTS = [
  'dist/index.html',
  'dist/404.html',
  'dist/search-index.json',
  'dist/build-record.json',
];
const DEFAULT_PREVIEW_PORT = 5173;
const PREVIEW_READY_PATTERN = /\[OK\]\s+dev:offline:\s+就绪.*?url=(https?:\/\/[^\s,)]+)/;
const PREVIEW_STOP_TIMEOUT_MS = 3000;

function isResumableInstall(ctx) {
  return Boolean(
    ctx.state &&
    Array.isArray(ctx.state.steps) &&
    ctx.state.steps.some(
      (step) => step.name === 'install' && (step.status === 'started' || step.status === 'failed')
    )
  );
}

function needsInstall(ctx, discovery) {
  if (discovery.dependencies.status === 'missing') return true;
  return discovery.dependencies.status === 'incomplete' && isResumableInstall(ctx);
}

function evaluateBlockers(ctx, discovery) {
  if (discovery.node.status !== 'ok') {
    return {
      status: 'invalid',
      code: 'unsupported_node',
      message: discovery.node.detail,
      nextAction: `安装 ${discovery.node.required || 'package.json engines 要求的'} 或更高版本 Node.js 后重试`,
    };
  }
  if (discovery.lockfile.status !== 'ok') {
    return {
      status: 'invalid',
      code: 'missing_lockfile',
      message: discovery.lockfile.detail,
      nextAction: '恢复 package-lock.json 后重试（新副本使用 npm ci）',
    };
  }
  if (discovery.configSource.status !== 'ok') {
    return {
      status: 'invalid',
      code: 'config_source_invalid',
      message: discovery.configSource.detail,
      nextAction: '运行 npm run config:doctor 诊断配置来源',
    };
  }
  if (discovery.dependencies.status === 'incomplete' && !isResumableInstall(ctx)) {
    return {
      status: 'failed',
      code: 'dependencies_incomplete',
      message: discovery.dependencies.detail,
      nextAction:
        'node_modules 存在但不完整；请手动运行 npm ci 重装后重试（本工具不会自动清空已有 node_modules）',
    };
  }
  return null;
}

function expectedPreviewUrl(ctx) {
  const envPort = Number(ctx.env.PORT || ctx.env.MENAV_PORT);
  const port =
    ctx.config.port || (Number.isInteger(envPort) && envPort > 0 ? envPort : DEFAULT_PREVIEW_PORT);
  return `http://localhost:${port}`;
}

function buildPlanResult(ctx, discovery) {
  const steps = discovery.steps.map((step) => ({ ...step }));
  const changes = [];
  const skipped = [];
  const blockers = evaluateBlockers(ctx, discovery);

  if (blockers) {
    return createResult({
      target: 'local',
      mode: 'plan',
      action: ctx.config.action,
      status: blockers.status,
      steps,
      changes,
      skipped,
      url: null,
      built: false,
      deployed: false,
      verification: { status: 'not_run' },
      nextAction: blockers.nextAction,
      retryable: false,
      error: { code: blockers.code, message: blockers.message, retryable: false },
    });
  }

  if (needsInstall(ctx, discovery)) {
    changes.push({
      kind: 'install',
      command: 'npm ci',
      description:
        discovery.dependencies.status === 'incomplete'
          ? '继续上次未完成的依赖安装（npm ci）'
          : '安装依赖到 node_modules（npm ci）',
      requiresAuthorization: false,
    });
  } else {
    skipped.push({ name: 'install', reason: '已有可用依赖，跳过安装' });
  }

  changes.push({
    kind: 'build',
    path: 'dist/',
    description: '离线构建静态产物到 dist/',
    requiresAuthorization: false,
  });

  let nextAction;
  if (ctx.config.action === 'build') {
    nextAction = '运行 npm run setup -- --target local --build 执行一次性构建';
  } else {
    const previewUrl = expectedPreviewUrl(ctx);
    changes.push({
      kind: 'preview',
      url: previewUrl,
      description: `启动本地预览服务（${previewUrl}）`,
      requiresAuthorization: false,
    });
    nextAction = '运行 npm run setup -- --target local 启动本地预览';
  }

  return createResult({
    target: 'local',
    mode: 'plan',
    action: ctx.config.action,
    status: 'ok',
    steps,
    changes,
    skipped,
    url: null,
    built: false,
    deployed: false,
    verification: { status: 'not_run' },
    nextAction,
    retryable: false,
  });
}

async function runNpmCi(ctx, deps, pushStep) {
  ctx.recordStep('install', 'started', '运行 npm ci');
  const { command, args } = deps.npmInvocation(['ci', '--no-audit', '--no-fund']);
  const outcome = await deps.runStreaming(command, args, {
    cwd: ctx.repoRoot,
    env: ctx.env,
    onOutput: (chunk, isStderr) => ctx.out.forward(chunk, isStderr),
  });

  if (outcome.code === 0) {
    pushStep('install', 'ok', 'npm ci 完成');
    return true;
  }

  const detail = outcome.errorCode
    ? `npm ci 无法执行（${outcome.errorCode}）`
    : `npm ci 退出码 ${outcome.code === null ? outcome.signal || '未知' : outcome.code}`;
  pushStep('install', 'failed', detail);
  return false;
}

async function runNodeScript(ctx, deps, relativeScript) {
  const registerScript = path.join(ctx.repoRoot, 'scripts', 'register-ts.cjs');
  const scriptPath = path.join(ctx.repoRoot, relativeScript);
  return deps.runStreaming(process.execPath, ['-r', registerScript, scriptPath], {
    cwd: ctx.repoRoot,
    env: ctx.env,
    onOutput: (chunk, isStderr) => ctx.out.forward(chunk, isStderr),
  });
}

function missingArtifacts(repoRoot) {
  return BUILD_ARTIFACTS.filter((file) => !fs.existsSync(path.join(repoRoot, file)));
}

function failedResult(ctx, steps, changes, skipped, fields) {
  return createResult({
    target: 'local',
    mode: 'apply',
    action: ctx.config.action,
    status: fields.status || 'failed',
    steps,
    changes,
    skipped,
    url: null,
    built: false,
    deployed: false,
    verification: { status: 'not_run' },
    nextAction: fields.nextAction,
    retryable: Boolean(fields.retryable),
    error: {
      code: fields.code || 'failed',
      message: fields.message || '执行失败',
      retryable: Boolean(fields.retryable),
    },
  });
}

async function applyBuild(ctx, deps, steps, changes, skipped) {
  const pushStep = (name, status, detail) => {
    const entry = { name, status };
    if (detail) entry.detail = detail;
    steps.push(entry);
    ctx.recordStep(name, status, detail);
  };

  const previousBuild = Array.isArray(ctx.state.steps)
    ? ctx.state.steps.find((step) => step.name === 'build' && step.status === 'ok')
    : null;
  const missing = missingArtifacts(ctx.repoRoot);

  if (previousBuild && missing.length === 0) {
    pushStep('build', 'skipped', '上次已完成构建且输入未变化，沿用 dist/');
    skipped.push({ name: 'build', reason: '上次已完成构建且输入未变化' });
    return {
      result: createResult({
        target: 'local',
        mode: 'apply',
        action: 'build',
        status: 'ok',
        steps,
        changes,
        skipped,
        url: null,
        built: true,
        deployed: false,
        verification: { status: 'not_run' },
        nextAction: null,
        retryable: false,
      }),
      exitCode: EXIT_CODES.OK,
    };
  }

  ctx.recordStep('build', 'started', '运行 scripts/build.ts');
  const outcome = await runNodeScript(ctx, deps, path.join('scripts', 'build.ts'));
  if (outcome.code !== 0) {
    const detail = outcome.errorCode
      ? `构建无法执行（${outcome.errorCode}）`
      : `构建退出码 ${outcome.code === null ? outcome.signal || '未知' : outcome.code}`;
    pushStep('build', 'failed', detail);
    return {
      result: failedResult(ctx, steps, changes, skipped, {
        code: 'build_failed',
        message: detail,
        nextAction: '查看构建日志中的配置或构建错误，修复后重试',
        retryable: false,
      }),
      exitCode: EXIT_CODES.FAILED,
    };
  }

  const missingAfterBuild = missingArtifacts(ctx.repoRoot);
  if (missingAfterBuild.length > 0) {
    const detail = `构建完成但缺少产物：${missingAfterBuild.join(', ')}`;
    pushStep('build', 'failed', detail);
    return {
      result: failedResult(ctx, steps, changes, skipped, {
        code: 'missing_artifacts',
        message: detail,
        nextAction: '运行 npm run config:doctor 诊断配置并重试构建',
        retryable: false,
      }),
      exitCode: EXIT_CODES.FAILED,
    };
  }

  pushStep('build', 'ok', '构建完成');
  changes.push({
    kind: 'build',
    path: 'dist/',
    description: '离线构建静态产物到 dist/',
    requiresAuthorization: false,
  });

  return {
    result: createResult({
      target: 'local',
      mode: 'apply',
      action: 'build',
      status: 'ok',
      steps,
      changes,
      skipped,
      url: null,
      built: true,
      deployed: false,
      verification: { status: 'not_run' },
      nextAction: null,
      retryable: false,
    }),
    exitCode: EXIT_CODES.OK,
  };
}

function applyPreview(ctx, steps, changes, skipped) {
  return new Promise((resolve) => {
    const pushStep = (name, status, detail) => {
      const entry = { name, status };
      if (detail) entry.detail = detail;
      steps.push(entry);
      ctx.recordStep(name, status, detail);
    };

    const env = { ...ctx.env };
    if (ctx.config.port) env.PORT = String(ctx.config.port);

    const registerScript = path.join(ctx.repoRoot, 'scripts', 'register-ts.cjs');
    const devScript = path.join(ctx.repoRoot, 'scripts', 'dev-offline.ts');
    const child = spawn(process.execPath, ['-r', registerScript, devScript], {
      cwd: ctx.repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    ctx.recordStep('preview', 'started', '启动本地预览');

    let ready = false;
    let stopping = false;
    let settled = false;
    let readyUrl = null;
    let forceTimer = null;
    let emitted = false;
    let readyResult = null;
    const buffers = { stdout: '', stderr: '' };

    const finish = (exitCode, result, emitted) => {
      if (settled) return;
      settled = true;
      if (forceTimer) clearTimeout(forceTimer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      if (!process.stdin.isTTY) {
        process.stdin.removeListener('end', onStdinEnd);
        process.stdin.removeListener('close', onStdinEnd);
        process.stdin.pause();
      }
      resolve({ result, exitCode, emitted });
    };

    const stop = (reason) => {
      if (stopping) return;
      stopping = true;
      ctx.out.log('info', `正在停止预览（${reason}）`);
      try {
        child.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
      } catch {
        // 子进程可能已退出
      }
      forceTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略
        }
        finish(EXIT_CODES.OK, readyResult, emitted);
      }, PREVIEW_STOP_TIMEOUT_MS);
      if (typeof forceTimer.unref === 'function') forceTimer.unref();
    };

    const onSignal = () => stop('收到中断信号');
    const onStdinEnd = () => stop('标准输入已关闭');

    const handleLine = (line, isStderr) => {
      ctx.out.forward(`${line}\n`, isStderr);
      if (ready) return;
      const match = line.match(PREVIEW_READY_PATTERN);
      if (!match) return;

      ready = true;
      readyUrl = match[1];
      pushStep('preview', 'ok', readyUrl);
      changes.push({
        kind: 'build',
        path: 'dist/',
        description: '构建静态产物（dev:offline）',
        requiresAuthorization: false,
      });
      changes.push({
        kind: 'preview',
        url: readyUrl,
        description: '本地预览服务',
        requiresAuthorization: false,
      });
      readyResult = createResult({
        target: 'local',
        mode: 'apply',
        action: 'preview',
        status: 'ready',
        steps,
        changes,
        skipped,
        url: readyUrl,
        built: true,
        deployed: false,
        verification: { status: 'not_run' },
        nextAction: '按 Ctrl+C 或关闭标准输入停止预览',
        retryable: false,
      });
      emitted = true;
      ctx.emit(readyResult);
    };

    const consume = (streamName, isStderr) => (chunk) => {
      buffers[streamName] += String(chunk);
      let newlineIndex = buffers[streamName].indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffers[streamName].slice(0, newlineIndex).replace(/\r$/, '');
        buffers[streamName] = buffers[streamName].slice(newlineIndex + 1);
        handleLine(line, isStderr);
        newlineIndex = buffers[streamName].indexOf('\n');
      }
    };

    if (child.stdout) child.stdout.on('data', consume('stdout', false));
    if (child.stderr) child.stderr.on('data', consume('stderr', true));

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    if (!process.stdin.isTTY) {
      process.stdin.resume();
      process.stdin.once('end', onStdinEnd);
      process.stdin.once('close', onStdinEnd);
    }

    child.on('error', (error) => {
      if (ready) return;
      const detail = `预览服务无法启动：${error && error.message ? error.message : String(error)}`;
      pushStep('preview', 'failed', detail);
      const result = failedResult(ctx, steps, changes, skipped, {
        code: 'preview_failed',
        message: detail,
        nextAction: '检查 Node.js 与依赖后重试；端口占用时改用 --port 指定其他端口',
        retryable: true,
      });
      finish(EXIT_CODES.FAILED, result, false);
    });

    child.on('exit', (code, signal) => {
      if (!ready) {
        const detail = `预览服务在就绪前退出（退出码 ${code === null ? signal || '未知' : code}）`;
        pushStep('preview', 'failed', detail);
        const result = failedResult(ctx, steps, changes, skipped, {
          code: 'preview_failed',
          message: detail,
          nextAction:
            '查看日志；端口占用时改用 --port 指定其他端口，配置错误时运行 npm run config:doctor',
          retryable: true,
        });
        finish(EXIT_CODES.FAILED, result, false);
        return;
      }

      ctx.recordStep('preview', 'ok', readyUrl);
      if (!stopping && code !== 0) {
        ctx.out.log(
          'error',
          `预览服务异常退出（退出码 ${code === null ? signal || '未知' : code}）`
        );
        finish(EXIT_CODES.FAILED, readyResult, emitted);
        return;
      }
      finish(EXIT_CODES.OK, readyResult, emitted);
    });
  });
}

async function applyLocal(ctx, deps, discovery) {
  const steps = discovery.steps.map((step) => ({ ...step }));
  const changes = [];
  const skipped = [];

  const blockers = evaluateBlockers(ctx, discovery);
  if (blockers) {
    return {
      result: failedResult(ctx, steps, changes, skipped, blockers),
      exitCode: exitCodeForStatus(blockers.status),
    };
  }

  const pushStep = (name, status, detail) => {
    const entry = { name, status };
    if (detail) entry.detail = detail;
    steps.push(entry);
    ctx.recordStep(name, status, detail);
  };

  if (needsInstall(ctx, discovery)) {
    ctx.out.log('info', '缺少可用依赖，运行 npm ci 安装');
    const installed = await runNpmCi(ctx, deps, pushStep);
    if (!installed) {
      return {
        result: failedResult(ctx, steps, changes, skipped, {
          code: 'install_failed',
          message: 'npm ci 失败',
          nextAction: '检查网络与 Node.js 版本后重试；依赖安装失败不会改动 config/user',
          retryable: true,
        }),
        exitCode: EXIT_CODES.FAILED,
      };
    }
    changes.push({
      kind: 'install',
      command: 'npm ci',
      description: '安装依赖到 node_modules',
      requiresAuthorization: false,
    });
    const verified = checkDependencies(ctx.repoRoot);
    if (verified.status !== 'ok') {
      pushStep('inspect_dependencies', 'failed', verified.detail);
      return {
        result: failedResult(ctx, steps, changes, skipped, {
          code: 'dependencies_incomplete',
          message: verified.detail,
          nextAction: '运行 npm ci 重装依赖后重试',
          retryable: false,
        }),
        exitCode: EXIT_CODES.FAILED,
      };
    }
  } else {
    pushStep('install', 'skipped', '已有可用依赖，跳过安装');
    skipped.push({ name: 'install', reason: '已有可用依赖' });
  }

  if (ctx.config.action === 'build') {
    return applyBuild(ctx, deps, steps, changes, skipped);
  }
  return applyPreview(ctx, steps, changes, skipped);
}

function createLocalAdapter(options = {}) {
  const deps = {
    runStreaming: options.runStreaming || runStreaming,
    npmInvocation: options.npmInvocation || npmInvocation,
  };
  return {
    id: 'local',
    supportsPlan: true,
    supportsApply: true,
    async discover(ctx) {
      return discoverCommon(ctx.repoRoot, ctx.env);
    },
    async plan(ctx, discovery) {
      const result = buildPlanResult(ctx, discovery);
      return { result, exitCode: exitCodeForStatus(result.status) };
    },
    async apply(ctx, discovery) {
      return applyLocal(ctx, deps, discovery);
    },
  };
}

module.exports = { createLocalAdapter, BUILD_ARTIFACTS, DEFAULT_PREVIEW_PORT };
