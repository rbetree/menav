'use strict';

const path = require('node:path');

const { EXIT_CODES, exitCodeForStatus } = require('./exit-codes.cjs');
const { createOutput } = require('./output.cjs');
const { createResult } = require('./result.cjs');
const { parseSetupArgs, setupHelpText } = require('./args.cjs');
const stateStore = require('./state.cjs');
const { createLocalAdapter } = require('./local-adapter.cjs');
const { createGithubPagesAdapter } = require('./github-pages-adapter.cjs');

function defaultAdapters(options = {}) {
  return {
    local: createLocalAdapter(),
    'github-pages': createGithubPagesAdapter({
      runGh: options.runGh,
      fetchImpl: options.fetchImpl,
      browserCheck: options.browserCheck,
      sleep: options.sleep,
      recheckDelayMs: options.recheckDelayMs,
      verifyRecheckAttempts: options.verifyRecheckAttempts,
      verifyPage: options.verifyPage,
      verifyQuery: options.verifyQuery,
    }),
  };
}

function invalidResult(message, nextAction) {
  return createResult({
    target: null,
    mode: null,
    status: 'invalid',
    steps: [],
    changes: [],
    url: null,
    built: false,
    deployed: false,
    verification: { status: 'not_run' },
    nextAction: nextAction || '运行 npm run setup -- --help 查看用法',
    retryable: false,
    error: { code: 'invalid_arguments', message, retryable: false },
  });
}

async function runSetup(argv, options = {}) {
  const repoRoot = options.repoRoot || path.resolve(__dirname, '..', '..', '..');
  const env = options.env || process.env;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const now = options.now || (() => new Date().toISOString());
  const args = Array.isArray(argv) ? argv : [];

  const parsed = parseSetupArgs(args);
  const out = createOutput({
    json: parsed.ok && parsed.config ? parsed.config.json : args.includes('--json'),
    stdout,
    stderr,
    env,
  });

  if (!parsed.ok) {
    const result = invalidResult(parsed.error);
    out.emitResult(result);
    return EXIT_CODES.INVALID;
  }
  if (parsed.help) {
    out.writeText(setupHelpText());
    return EXIT_CODES.OK;
  }

  const config = parsed.config;
  const adapters = options.adapters || defaultAdapters(options);
  const adapter = adapters[config.target];
  if (!adapter) {
    const available = Object.keys(adapters).join('、');
    const result = createResult({
      target: config.target,
      mode: config.mode,
      action: config.target === 'local' ? config.action : undefined,
      status: 'invalid',
      steps: [],
      changes: [],
      url: null,
      built: false,
      deployed: false,
      verification: { status: 'not_run' },
      nextAction: `使用 --target 指定支持的目标（${available}）`,
      retryable: false,
      error: { code: 'unknown_target', message: `未知目标: ${config.target}`, retryable: false },
    });
    out.emitResult(result);
    return EXIT_CODES.INVALID;
  }

  if (config.mode === 'apply' && adapter.supportsApply === false) {
    const result = createResult({
      target: config.target,
      mode: config.mode,
      status: 'unsupported',
      steps: [],
      changes: [],
      url: null,
      built: false,
      deployed: false,
      verification: { status: 'not_run' },
      nextAction: adapter.applyUnsupportedReason || `${config.target} 暂不支持 --apply`,
      retryable: false,
      error: {
        code: 'unsupported_mode',
        message: `${config.target} 目标当前不支持 --apply`,
        retryable: false,
      },
    });
    out.emitResult(result);
    return EXIT_CODES.INVALID;
  }
  if (config.mode === 'plan' && adapter.supportsPlan === false) {
    const result = createResult({
      target: config.target,
      mode: config.mode,
      status: 'unsupported',
      steps: [],
      changes: [],
      url: null,
      built: false,
      deployed: false,
      verification: { status: 'not_run' },
      nextAction: `${config.target} 目标不支持 --plan`,
      retryable: false,
      error: {
        code: 'unsupported_mode',
        message: `${config.target} 目标不支持 --plan`,
        retryable: false,
      },
    });
    out.emitResult(result);
    return EXIT_CODES.INVALID;
  }

  const ctx = {
    repoRoot,
    env,
    config,
    out,
    now,
    log: (level, message) => out.log(level, message),
  };

  let discovery;
  try {
    discovery = await adapter.discover(ctx);
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error);
    const result = createResult({
      target: config.target,
      mode: config.mode,
      action: config.target === 'local' ? config.action : undefined,
      status: 'failed',
      steps: [],
      changes: [],
      url: null,
      built: false,
      deployed: false,
      verification: { status: 'not_run' },
      nextAction: '检查本机环境后重试',
      retryable: true,
      error: { code: 'discovery_failed', message, retryable: true },
    });
    out.emitResult(result);
    return EXIT_CODES.FAILED;
  }

  const discoveryIdentity = (discovery && discovery.identity) || {};
  const inputVersion = stateStore.computeInputVersion(
    repoRoot,
    (discovery && discovery.git) || null
  );
  const identity = {
    target: config.target,
    repository: discoveryIdentity.repository || `local:${path.basename(path.resolve(repoRoot))}`,
    branch: discoveryIdentity.branch || 'main',
    account: discoveryIdentity.account || null,
    projectId: discoveryIdentity.projectId || null,
    inputVersion,
  };
  const operationId = stateStore.computeOperationId(identity);
  const existingState = stateStore.readState(repoRoot, config.target);
  const resumed = Boolean(existingState && existingState.operationId === operationId);
  const state = resumed
    ? {
        ...existingState,
        steps: Array.isArray(existingState.steps) ? existingState.steps : [],
        resources: Array.isArray(existingState.resources) ? existingState.resources : [],
      }
    : stateStore.createState({ ...identity, operationId }, now());

  const persistState = () => {
    if (config.mode !== 'apply' || options.persistState === false) return;
    try {
      stateStore.writeState(repoRoot, config.target, state);
    } catch (error) {
      out.log(
        'warn',
        `无法写入状态文件：${error && error.message ? error.message : String(error)}`
      );
    }
  };

  ctx.identity = identity;
  ctx.operationId = operationId;
  ctx.state = state;
  ctx.resumed = resumed;
  ctx.recordStep = (name, status, detail) => {
    stateStore.recordStateStep(state, name, status, detail, now(), env);
    persistState();
  };
  ctx.recordResource = (resource) => {
    stateStore.recordStateResource(state, resource, now());
    persistState();
  };
  ctx.emit = (result) => {
    out.emitResult({ ...result, operationId });
  };

  if (config.mode === 'apply' && Array.isArray(discovery.steps)) {
    discovery.steps.forEach((step) => ctx.recordStep(step.name, step.status, step.detail));
  }

  let outcome;
  try {
    outcome =
      config.mode === 'plan'
        ? await adapter.plan(ctx, discovery)
        : await adapter.apply(ctx, discovery);
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error);
    const result = createResult({
      target: config.target,
      mode: config.mode,
      action: config.target === 'local' ? config.action : undefined,
      status: 'failed',
      operationId,
      steps: discovery.steps || [],
      changes: [],
      url: null,
      built: false,
      deployed: false,
      verification: { status: 'not_run' },
      nextAction: '查看错误信息，修复后重试',
      retryable: true,
      error: { code: 'execution_failed', message, retryable: true },
    });
    out.emitResult(result);
    return EXIT_CODES.FAILED;
  }

  const finalResult = { ...(outcome.result || {}), operationId };
  state.lastVerification = finalResult.verification ||
    state.lastVerification || { status: 'not_run' };
  state.updatedAt = now();
  persistState();

  if (!outcome.emitted) out.emitResult(finalResult);

  if (typeof outcome.exitCode === 'number') return outcome.exitCode;
  return exitCodeForStatus(finalResult.status);
}

module.exports = { runSetup, defaultAdapters };
