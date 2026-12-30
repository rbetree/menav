'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { EXIT_CODES, exitCodeForStatus } = require('./exit-codes.cjs');
const { createResult } = require('./result.cjs');
const { discoverCommon, sanitizeRemoteUrl } = require('./discover.cjs');
const { runProcessSync } = require('./process.cjs');
const { verifySite } = require('../verify/site-verifier.cjs');

const PROBE_ORDER = [
  'inspect_github_auth',
  'inspect_repository',
  'inspect_repository_files',
  'inspect_branch',
  'inspect_workflow',
  'inspect_pages_variable',
  'inspect_pages',
];
const WORKFLOW_FILE = '.github/workflows/deploy.yml';
const WORKFLOW_NAME = 'Build and Deploy Site';
const DEFAULT_POLL_INTERVAL_MS = 2000;
const MAX_POLL_INTERVAL_MS = 10000;
const POLL_BACKOFF = 1.5;
const MAX_BOT_COMMITS = 5;
const VERIFY_RECHECK_ATTEMPTS = 3;
const DEFAULT_RECHECK_DELAY_MS = 3000;
const CACHE_SENSITIVE_CHECKS = new Set([
  'homepage',
  'expected_version',
  'build_manifest',
  'page',
  'search_index',
  'index_version',
  'search',
  'subpath_assets',
  'theme_fonts',
]);

function defaultRunGh(args, options = {}) {
  return runProcessSync('gh', args, {
    timeoutMs: options.timeoutMs || 15000,
    env: {
      ...process.env,
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      NO_COLOR: '1',
      CLICOLOR: '0',
    },
  });
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function classifyGhFailure(result) {
  if (!result) return { kind: 'unknown' };
  if (result.errorCode === 'ENOENT') return { kind: 'gh_missing' };
  if (result.timedOut) return { kind: 'timeout' };

  const text = `${result.stderr || ''}\n${result.stdout || ''}`;
  if (/Unexpected inputs provided/i.test(text))
    return { kind: 'unexpected_inputs', httpStatus: 422 };
  if (/HTTP 409|already exists|already taken|already been created/i.test(text)) {
    return { kind: 'already_exists', httpStatus: 409 };
  }
  if (
    /HTTP 401|bad credentials|requires authentication|not logged in|gh auth login|To get started with GitHub CLI/i.test(
      text
    )
  ) {
    return { kind: 'auth', httpStatus: 401 };
  }
  if (/HTTP 403|Forbidden|Resource not accessible|insufficient|scopes?|permission/i.test(text)) {
    return { kind: 'permission', httpStatus: 403 };
  }
  if (/HTTP 404|Not Found|could not resolve to a Repository/i.test(text)) {
    return { kind: 'not_found', httpStatus: 404 };
  }
  if (/HTTP 429|rate limit/i.test(text)) return { kind: 'rate_limit', httpStatus: 429 };
  if (
    /HTTP 5\d\d|dial tcp|no such host|connection refused|i\/o timeout|TLS handshake|proxyconnect|network is unreachable|EOF/i.test(
      text
    )
  ) {
    return { kind: 'network' };
  }
  if (result.errorCode === 'ETIMEDOUT' || result.signal) return { kind: 'timeout' };
  return { kind: 'unknown' };
}

function ghBlocker(result, context) {
  const failure = classifyGhFailure(result);
  switch (failure.kind) {
    case 'gh_missing':
      return {
        status: 'needs_auth',
        code: 'gh_missing',
        message: '未找到 GitHub CLI（gh）',
        nextAction: '安装 GitHub CLI 并运行 gh auth login 后重试',
        retryable: false,
      };
    case 'auth':
      return {
        status: 'needs_auth',
        code: 'not_authenticated',
        message: `${context}：尚未登录 GitHub 或凭据无效`,
        nextAction: '运行 gh auth login 登录所选 GitHub 账号后重试',
        retryable: false,
      };
    case 'permission':
      return {
        status: 'needs_auth',
        code: 'permission_denied',
        message: `${context}：权限不足`,
        nextAction: '使用有权限的 GitHub 账号，或请仓库管理员授权后重试',
        retryable: false,
      };
    case 'not_found':
      return {
        status: 'target_not_found',
        code: 'target_not_found',
        message: `${context}：目标不存在或当前账号无权访问`,
        nextAction: '确认 --repo、--branch 与仓库名后重试；尚未创建仓库时先 Fork 本仓库',
        retryable: false,
      };
    case 'rate_limit':
      return {
        status: 'network_error',
        code: 'rate_limited',
        message: `${context}：GitHub API 限流`,
        nextAction: '等待限流窗口重置后重试',
        retryable: true,
      };
    case 'timeout':
      return {
        status: 'timeout',
        code: 'timeout',
        message: `${context}：请求超时`,
        nextAction: '检查网络后重试，或增大 --timeout',
        retryable: true,
      };
    case 'network':
      return {
        status: 'network_error',
        code: 'network_error',
        message: `${context}：无法连接 GitHub API`,
        nextAction: '检查网络或代理后重试',
        retryable: true,
      };
    case 'already_exists':
      return {
        status: 'conflict',
        code: 'already_exists',
        message: `${context}：目标已存在`,
        nextAction: '先读取服务端现状再决定是否继续，避免重复创建',
        retryable: false,
      };
    default:
      return {
        status: 'failed',
        code: 'gh_failed',
        message: `${context}：gh 命令失败`,
        nextAction: '运行 gh auth status 检查 GitHub CLI 状态后重试',
        retryable: true,
      };
  }
}

function isTransientFailure(result) {
  const kind = classifyGhFailure(result).kind;
  return kind === 'network' || kind === 'rate_limit' || kind === 'timeout';
}

function parseRepoFromRemote(remoteUrl) {
  const trimmed = sanitizeRemoteUrl(remoteUrl);
  if (!trimmed) return null;
  const patterns = [
    /^git@[^:]+:([^/]+)\/([^/]+?)(?:\.git)?$/,
    /^https?:\/\/[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/,
    /^ssh:\/\/[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?$/,
  ];
  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match) return `${match[1]}/${match[2]}`;
  }
  return null;
}

function predictedPagesUrl(owner, repoName) {
  const lowerOwner = owner.toLowerCase();
  const lowerRepo = repoName.toLowerCase();
  if (lowerRepo === `${lowerOwner}.github.io`) return `https://${lowerOwner}.github.io/`;
  return `https://${lowerOwner}.github.io/${repoName}/`;
}

function discoverGithubPages(ctx, runGh) {
  const common = discoverCommon(ctx.repoRoot, ctx.env);
  const steps = common.steps.map((step) => ({ ...step }));
  const skipped = [];
  const risks = [];
  const resource = {
    repository: null,
    branch: null,
    visibility: null,
    defaultBranch: null,
    branchHeadSha: null,
    permissions: null,
    ownerType: null,
    workflowState: null,
    workflowId: null,
    workflowSupportsTracking: false,
    pagesState: null,
    pagesUrl: null,
    variableValue: null,
  };
  const identity = {
    repository: common.identity.repository,
    branch: ctx.config.branch || 'main',
    account: null,
    projectId: null,
  };

  const finishBlocked = (status, code, message, nextAction, retryable) => ({
    ...common,
    steps,
    skipped,
    risks,
    resource,
    identity,
    status,
    blocker: { status, code, message, nextAction, retryable: Boolean(retryable) },
  });

  const gh = (args) => runGh(args, { timeoutMs: ctx.config.timeoutMs });

  if (common.node.status !== 'ok') {
    return finishBlocked(
      'invalid',
      'unsupported_node',
      common.node.detail,
      `安装 ${common.node.required || 'package.json engines 要求的'} 或更高版本 Node.js 后重试`,
      false
    );
  }
  if (common.lockfile.status !== 'ok') {
    return finishBlocked(
      'invalid',
      'missing_lockfile',
      common.lockfile.detail,
      '恢复 package-lock.json 后重试',
      false
    );
  }
  if (common.configSource.status !== 'ok') {
    return finishBlocked(
      'invalid',
      'config_source_invalid',
      common.configSource.detail,
      '运行 npm run config:doctor 诊断配置来源',
      false
    );
  }
  if (common.dependencies.status === 'incomplete') {
    return finishBlocked(
      'failed',
      'dependencies_incomplete',
      common.dependencies.detail,
      '请手动运行 npm ci 重装依赖后重试（本工具不会自动清空已有 node_modules）',
      false
    );
  }

  const repoArg = ctx.config.repo || parseRepoFromRemote(common.git.remoteUrl);
  if (!repoArg || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoArg)) {
    steps.push({
      name: 'inspect_repository',
      status: 'failed',
      detail: '无法确定目标仓库：使用 --repo owner/name 或配置 origin 远端',
    });
    for (let index = 1; index < PROBE_ORDER.length; index += 1) {
      steps.push({ name: PROBE_ORDER[index], status: 'skipped', detail: '未执行：缺少目标仓库' });
      skipped.push({ name: PROBE_ORDER[index], reason: '缺少目标仓库' });
    }
    return finishBlocked(
      'invalid',
      'missing_repository',
      '无法确定目标仓库',
      '使用 --repo owner/name 指定仓库，或为 git origin 配置 GitHub 远端后重试',
      false
    );
  }

  const branch = ctx.config.branch || 'main';
  const [inputOwner, inputRepo] = repoArg.split('/');
  let targetOwner = inputOwner;
  let targetRepo = inputRepo;
  identity.repository = repoArg;
  identity.projectId = repoArg;
  identity.branch = branch;
  resource.repository = repoArg;
  resource.branch = branch;

  const blockedAt = (probeIndex, stepName, info) => {
    steps.push({ name: stepName, status: 'failed', detail: info.message });
    for (let index = probeIndex + 1; index < PROBE_ORDER.length; index += 1) {
      steps.push({ name: PROBE_ORDER[index], status: 'skipped', detail: '未执行：前置探测失败' });
      skipped.push({ name: PROBE_ORDER[index], reason: '前置探测失败' });
    }
    return finishBlocked(info.status, info.code, info.message, info.nextAction, info.retryable);
  };

  // 探测 0：身份
  const authResult = gh(['api', 'user']);
  if (authResult.status !== 0) {
    return blockedAt(0, 'inspect_github_auth', ghBlocker(authResult, '读取 GitHub 身份'));
  }
  const user = parseJsonSafe(authResult.stdout);
  if (!user || typeof user.login !== 'string' || !user.login) {
    return blockedAt(0, 'inspect_github_auth', {
      status: 'failed',
      code: 'invalid_response',
      message: '读取 GitHub 身份：响应无效',
      nextAction: '重试',
      retryable: true,
    });
  }
  identity.account = user.login;
  steps.push({ name: 'inspect_github_auth', status: 'ok', detail: `账号 ${user.login}` });

  // 探测 1：仓库与权限
  const repoResult = gh(['api', `repos/${inputOwner}/${inputRepo}`]);
  if (repoResult.status !== 0) {
    return blockedAt(1, 'inspect_repository', ghBlocker(repoResult, `读取仓库 ${repoArg}`));
  }
  const repo = parseJsonSafe(repoResult.stdout);
  if (!repo || typeof repo !== 'object') {
    return blockedAt(1, 'inspect_repository', {
      status: 'failed',
      code: 'invalid_response',
      message: `读取仓库 ${repoArg}：响应无效`,
      nextAction: '重试',
      retryable: true,
    });
  }
  if (typeof repo.full_name === 'string' && /^[^/]+\/[^/]+$/.test(repo.full_name)) {
    resource.repository = repo.full_name;
    const [fullOwner, fullRepo] = repo.full_name.split('/');
    targetOwner = fullOwner;
    targetRepo = fullRepo;
    identity.repository = repo.full_name;
    identity.projectId = repo.full_name;
  }
  const permissions =
    repo.permissions && typeof repo.permissions === 'object' ? repo.permissions : {};
  resource.permissions = { admin: Boolean(permissions.admin), push: Boolean(permissions.push) };
  resource.ownerType =
    repo.owner && typeof repo.owner.type === 'string' ? String(repo.owner.type) : null;
  if (!permissions.admin && !permissions.push) {
    return blockedAt(1, 'inspect_repository', {
      status: 'needs_auth',
      code: 'permission_denied',
      message: `读取仓库 ${resource.repository}：权限不足，需要仓库写权限`,
      nextAction: '使用有写权限的 GitHub 账号，或请仓库管理员授权后重试',
      retryable: false,
    });
  }
  if (repo.archived) {
    return blockedAt(1, 'inspect_repository', {
      status: 'conflict',
      code: 'repository_archived',
      message: `仓库 ${resource.repository} 已归档，无法配置 Pages 与 Actions`,
      nextAction: '取消归档或改用其他仓库后重试',
      retryable: false,
    });
  }
  const visibility =
    typeof repo.visibility === 'string' ? repo.visibility : repo.private ? 'private' : 'public';
  resource.visibility = visibility;
  resource.defaultBranch = typeof repo.default_branch === 'string' ? repo.default_branch : null;
  steps.push({
    name: 'inspect_repository',
    status: 'ok',
    detail: `仓库 ${resource.repository}，可见性 ${visibility}，权限 ${permissions.admin ? 'admin' : 'push'}`,
  });
  if (visibility !== 'public') {
    risks.push(
      '仓库不是公开仓库：GitHub Pages 的可用性与费用取决于账号计划，站点访问范围也需要确认'
    );
  }
  if (resource.ownerType === 'Organization') {
    risks.push('仓库属于组织：需确认组织允许启用 Pages 与 Actions，并核对成员权限与站点访问范围');
  }

  // 探测 2：确认目标仓库是 MeNav 项目且带有部署工作流
  const packageResult = gh(['api', `repos/${targetOwner}/${targetRepo}/contents/package.json`]);
  if (packageResult.status !== 0) {
    const info = ghBlocker(packageResult, `读取 ${resource.repository} 的 package.json`);
    if (info.code === 'target_not_found') {
      return blockedAt(2, 'inspect_repository_files', {
        status: 'conflict',
        code: 'name_conflict',
        message: `同名冲突：${resource.repository} 缺少 package.json，不是 MeNav 仓库`,
        nextAction: 'Fork 本仓库或用 --repo 指定 MeNav 仓库后重试',
        retryable: false,
      });
    }
    return blockedAt(2, 'inspect_repository_files', info);
  }
  const packageFile = parseJsonSafe(packageResult.stdout);
  const packageContent =
    packageFile && typeof packageFile.content === 'string'
      ? Buffer.from(packageFile.content, 'base64').toString('utf8')
      : '';
  const packageJson = parseJsonSafe(packageContent);
  if (!packageJson || packageJson.name !== 'menav') {
    return blockedAt(2, 'inspect_repository_files', {
      status: 'conflict',
      code: 'name_conflict',
      message: `同名冲突：${resource.repository} 的 package.json 不是 MeNav 项目`,
      nextAction: 'Fork 本仓库或用 --repo 指定 MeNav 仓库后重试',
      retryable: false,
    });
  }

  const workflowFileResult = gh([
    'api',
    `repos/${targetOwner}/${targetRepo}/contents/${WORKFLOW_FILE}`,
  ]);
  if (workflowFileResult.status !== 0) {
    const info = ghBlocker(workflowFileResult, `读取 ${resource.repository} 的部署工作流文件`);
    if (info.code === 'target_not_found') {
      return blockedAt(2, 'inspect_repository_files', {
        status: 'conflict',
        code: 'name_conflict',
        message: `同名冲突：${resource.repository} 缺少 ${WORKFLOW_FILE}，无法使用 ${WORKFLOW_NAME} 工作流`,
        nextAction: 'Fork 本仓库或选择包含部署工作流的仓库后重试',
        retryable: false,
      });
    }
    return blockedAt(2, 'inspect_repository_files', info);
  }
  const workflowFile = parseJsonSafe(workflowFileResult.stdout);
  const workflowContent =
    workflowFile && typeof workflowFile.content === 'string'
      ? Buffer.from(workflowFile.content, 'base64').toString('utf8')
      : '';
  resource.workflowSupportsTracking = /tracking_id/.test(workflowContent);
  steps.push({
    name: 'inspect_repository_files',
    status: 'ok',
    detail: `package.json 与 ${WORKFLOW_FILE} 属于 MeNav 仓库${
      resource.workflowSupportsTracking ? '，工作流支持追踪标识' : '，工作流未包含追踪标识'
    }`,
  });

  // 探测 3：目标分支
  const branchResult = gh([
    'api',
    `repos/${targetOwner}/${targetRepo}/branches/${encodeURIComponent(branch)}`,
  ]);
  if (branchResult.status !== 0) {
    const info = ghBlocker(branchResult, `读取分支 ${branch}`);
    if (info.code === 'target_not_found') {
      info.message = `目标分支 ${branch} 不存在`;
      info.nextAction = '确认 --branch 或先推送目标分支后重试';
    }
    return blockedAt(3, 'inspect_branch', info);
  }
  const branchData = parseJsonSafe(branchResult.stdout);
  resource.branchHeadSha =
    branchData && branchData.commit && typeof branchData.commit.sha === 'string'
      ? branchData.commit.sha
      : null;
  steps.push({
    name: 'inspect_branch',
    status: 'ok',
    detail: `目标分支 ${branch}${
      resource.branchHeadSha ? `@${resource.branchHeadSha.slice(0, 12)}` : ''
    }`,
  });

  // 探测 4：部署工作流状态
  const workflowResult = gh([
    'api',
    `repos/${targetOwner}/${targetRepo}/actions/workflows/deploy.yml`,
  ]);
  if (workflowResult.status !== 0) {
    const info = ghBlocker(workflowResult, '读取部署工作流状态');
    if (info.code === 'target_not_found') {
      return blockedAt(4, 'inspect_workflow', {
        status: 'conflict',
        code: 'workflow_unavailable',
        message: '目标仓库未启用 Actions 或缺少 deploy.yml 工作流',
        nextAction: '在仓库 Actions 页面启用工作流后重试',
        retryable: false,
      });
    }
    return blockedAt(4, 'inspect_workflow', info);
  }
  const workflow = parseJsonSafe(workflowResult.stdout);
  const workflowState = workflow && typeof workflow.state === 'string' ? workflow.state : 'unknown';
  resource.workflowState = workflowState;
  resource.workflowId = workflow && workflow.id !== undefined ? workflow.id : null;
  steps.push({ name: 'inspect_workflow', status: 'ok', detail: `工作流状态 ${workflowState}` });

  // 探测 5：ENABLE_GITHUB_PAGES 变量
  const variableResult = gh([
    'api',
    `repos/${targetOwner}/${targetRepo}/actions/variables/ENABLE_GITHUB_PAGES`,
  ]);
  if (variableResult.status !== 0) {
    const failure = classifyGhFailure(variableResult);
    if (failure.kind === 'not_found') {
      resource.variableValue = null;
      steps.push({
        name: 'inspect_pages_variable',
        status: 'ok',
        detail: 'ENABLE_GITHUB_PAGES 未设置，默认启用',
      });
    } else {
      return blockedAt(
        5,
        'inspect_pages_variable',
        ghBlocker(variableResult, '读取 Actions 变量 ENABLE_GITHUB_PAGES')
      );
    }
  } else {
    const variable = parseJsonSafe(variableResult.stdout);
    const value = variable && variable.value !== undefined ? String(variable.value) : '';
    resource.variableValue = value;
    if (value.trim().toLowerCase() === 'false') {
      if (!ctx.config.enablePages) {
        return blockedAt(5, 'inspect_pages_variable', {
          status: 'conflict',
          code: 'pages_disabled',
          message: '仓库变量 ENABLE_GITHUB_PAGES=false 会跳过部署',
          nextAction:
            '确认是否需要 GitHub Pages；需要时在仓库变量中设为 true 或加 --enable-pages 后重试，否则改用其他托管',
          retryable: false,
        });
      }
      steps.push({
        name: 'inspect_pages_variable',
        status: 'ok',
        detail: 'ENABLE_GITHUB_PAGES=false，--enable-pages 将在执行时设为 true',
      });
    } else {
      steps.push({
        name: 'inspect_pages_variable',
        status: 'ok',
        detail: `ENABLE_GITHUB_PAGES=${value || 'true'}`,
      });
    }
  }

  // 探测 6：Pages 配置；只有明确的 404 才视为尚未创建
  const pagesResult = gh(['api', `repos/${targetOwner}/${targetRepo}/pages`]);
  if (pagesResult.status !== 0) {
    const failure = classifyGhFailure(pagesResult);
    if (failure.kind === 'not_found') {
      resource.pagesState = 'missing';
      steps.push({ name: 'inspect_pages', status: 'ok', detail: 'Pages 站点尚未创建' });
    } else {
      return blockedAt(6, 'inspect_pages', ghBlocker(pagesResult, '读取 Pages 配置'));
    }
  } else {
    const pages = parseJsonSafe(pagesResult.stdout);
    if (!pages || typeof pages !== 'object') {
      return blockedAt(6, 'inspect_pages', {
        status: 'failed',
        code: 'invalid_response',
        message: '读取 Pages 配置：响应无效',
        nextAction: '重试',
        retryable: true,
      });
    }
    resource.pagesUrl = typeof pages.html_url === 'string' ? pages.html_url : null;
    const buildType = typeof pages.build_type === 'string' ? pages.build_type : '';
    resource.pagesState = buildType === 'workflow' ? 'workflow' : 'legacy';
    steps.push({
      name: 'inspect_pages',
      status: 'ok',
      detail:
        resource.pagesState === 'workflow'
          ? `Pages 来源已是 GitHub Actions（${resource.pagesUrl || '地址未知'}）`
          : `Pages 已存在但来源为 ${buildType || 'branch'}（${resource.pagesUrl || '地址未知'}）`,
    });
  }

  return {
    ...common,
    steps,
    skipped,
    risks,
    resource,
    identity,
    status: 'ok',
    blocker: null,
    targetOwner,
    targetRepo,
  };
}

function planGithubPages(ctx, discovery) {
  const steps = discovery.steps.map((step) => ({ ...step }));
  const skipped = discovery.skipped.slice();
  const risks = discovery.risks.slice();

  if (discovery.blocker) {
    const blocker = discovery.blocker;
    return {
      result: createResult({
        target: 'github-pages',
        mode: 'plan',
        status: blocker.status,
        operationId: ctx.operationId,
        steps,
        changes: [],
        skipped,
        risks,
        url: null,
        built: false,
        deployed: false,
        verification: { status: 'not_run' },
        nextAction: blocker.nextAction,
        retryable: blocker.retryable,
        error: {
          code: blocker.code,
          message: blocker.message,
          retryable: blocker.retryable,
        },
      }),
      exitCode: exitCodeForStatus(blocker.status),
    };
  }

  const resource = discovery.resource;
  const changes = [];
  const privateRepo = resource.visibility !== 'public';
  const costRisk = privateRepo ? '私有仓库的 Pages 可用性与费用取决于账号计划' : 'none';

  if (discovery.dependencies.status === 'missing') {
    skipped.push({ name: 'install', reason: '远程 Actions 构建，本地无需安装依赖' });
  } else {
    skipped.push({ name: 'install', reason: '已有可用依赖' });
  }

  if (resource.pagesState === 'missing') {
    changes.push({
      kind: 'create_pages_site',
      resource: resource.repository,
      description: '创建 GitHub Pages 站点并将来源设为 GitHub Actions',
      requiresAuthorization: true,
      requiresAdmin: true,
      costRisk,
    });
  } else if (resource.pagesState === 'legacy') {
    changes.push({
      kind: 'switch_pages_source',
      resource: resource.repository,
      description: '将 Pages 来源从分支切换为 GitHub Actions',
      requiresAuthorization: true,
      requiresAdmin: true,
      costRisk,
    });
  } else {
    skipped.push({ name: 'create_pages_site', reason: 'Pages 来源已是 GitHub Actions' });
  }

  if (resource.workflowState !== 'active') {
    changes.push({
      kind: 'enable_workflow',
      resource: WORKFLOW_FILE,
      description: `启用 ${WORKFLOW_NAME} 工作流`,
      requiresAuthorization: true,
      requiresAdmin: true,
      costRisk: 'none',
    });
  } else {
    skipped.push({ name: 'enable_workflow', reason: '工作流已启用' });
  }

  if (resource.variableValue === 'false') {
    changes.push({
      kind: 'enable_pages_variable',
      resource: 'ENABLE_GITHUB_PAGES',
      description: '将仓库变量 ENABLE_GITHUB_PAGES 设为 true',
      requiresAuthorization: true,
      requiresAdmin: true,
      costRisk: 'none',
    });
  } else {
    skipped.push({
      name: 'enable_pages_variable',
      reason: 'ENABLE_GITHUB_PAGES 未禁用 GitHub Pages',
    });
  }

  const commitDetail = resource.branchHeadSha
    ? `（提交 ${resource.branchHeadSha.slice(0, 12)}）`
    : '';
  changes.push({
    kind: 'trigger_workflow_run',
    resource: `${resource.repository}@${resource.branch}`,
    commit: resource.branchHeadSha || null,
    description: `在 ${resource.branch} 分支手动运行 ${WORKFLOW_NAME} 工作流${commitDetail}`,
    requiresAuthorization: true,
    costRisk: 'none',
  });

  if (privateRepo) {
    risks.push('Pages 站点可能对公开互联网可见，即使仓库为私有');
  }

  const url = resource.pagesUrl || predictedPagesUrl(discovery.targetOwner, discovery.targetRepo);

  return {
    result: createResult({
      target: 'github-pages',
      mode: 'plan',
      status: 'ok',
      operationId: ctx.operationId,
      steps,
      changes,
      skipped,
      risks,
      url,
      built: false,
      deployed: false,
      verification: { status: 'not_run' },
      nextAction:
        '核对计划与授权项后运行 npm run setup -- --target github-pages --apply；执行会写入 Pages/Actions 配置并触发工作流',
      retryable: false,
    }),
    exitCode: EXIT_CODES.OK,
  };
}

function readRepoPackageVersion(repoRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

function nextPollInterval(current, initial) {
  const cap = Math.max(MAX_POLL_INTERVAL_MS, initial);
  return Math.min(Math.max(Math.round(current * POLL_BACKOFF), current + 1), cap);
}

function isBotCommit(commit) {
  const login =
    commit && commit.author && typeof commit.author.login === 'string' ? commit.author.login : '';
  const name =
    commit && commit.commit && commit.commit.author && typeof commit.commit.author.name === 'string'
      ? commit.commit.author.name
      : '';
  return login === 'github-actions[bot]' || name === 'github-actions[bot]';
}

function checkSourceCommit({ gh, repoPath, run, manifest, expectedSha }) {
  const runSha =
    run && typeof run.head_sha === 'string' && run.head_sha ? run.head_sha : expectedSha;
  if (!manifest) {
    return {
      status: 'failed',
      code: 'missing_build_manifest',
      detail: '站点缺少版本清单，无法核对构建提交',
      nextAction: '确认部署产物包含 menav-build.json 后重试',
    };
  }
  const actual = typeof manifest.commit === 'string' ? manifest.commit.toLowerCase() : null;
  if (!actual) {
    return {
      status: 'failed',
      code: 'build_commit_unknown',
      detail: '版本清单缺少提交信息，无法确认来源版本',
      nextAction: '使用包含 git 元数据的 CI 构建重新部署后重试',
    };
  }
  if (actual === String(runSha).toLowerCase()) {
    return { status: 'ok', detail: `运行提交 ${runSha.slice(0, 12)} 与产物提交一致` };
  }
  const compareResult = gh(['api', `${repoPath}/compare/${runSha}...${actual}`]);
  if (compareResult.status !== 0) {
    return {
      status: 'failed',
      code: 'build_commit_unverified',
      detail: `无法比较运行提交 ${runSha.slice(0, 12)} 与产物提交 ${actual.slice(0, 12)}`,
      nextAction: '稍后重跑 apply 或 verify --expect-commit 复核',
    };
  }
  const compare = parseJsonSafe(compareResult.stdout);
  if (!compare || typeof compare !== 'object') {
    return {
      status: 'failed',
      code: 'build_commit_unverified',
      detail: '比较运行提交与产物提交：响应无效',
      nextAction: '稍后重跑 apply 或 verify --expect-commit 复核',
    };
  }
  if (compare.status === 'identical') {
    return { status: 'ok', detail: `运行提交 ${runSha.slice(0, 12)} 与产物提交一致` };
  }
  const commits = Array.isArray(compare.commits) ? compare.commits : [];
  if (
    compare.status === 'ahead' &&
    commits.length > 0 &&
    commits.length <= MAX_BOT_COMMITS &&
    commits.every(isBotCommit)
  ) {
    return {
      status: 'ok',
      detail: `产物提交 ${actual.slice(0, 12)} 由书签导入机器人追加（${commits.length} 个提交）`,
    };
  }
  return {
    status: 'failed',
    code: 'stale_artifact',
    detail: `产物提交 ${actual.slice(0, 12)} 与本次运行提交 ${runSha.slice(0, 12)} 不一致（compare=${String(compare.status)}）`,
    nextAction: `可能命中旧缓存或旧部署；稍后重跑 apply 或 verify --url <地址> --expect-commit ${runSha.slice(0, 12)} 复核`,
  };
}

function withSourceCheck(verification, sourceCheck) {
  const checks = Array.isArray(verification && verification.checks)
    ? verification.checks.slice()
    : [];
  checks.push({
    name: 'source_commit',
    status: sourceCheck.status === 'ok' ? 'ok' : 'failed',
    detail: sourceCheck.detail,
  });
  const status =
    sourceCheck.status === 'ok' && verification && verification.status
      ? verification.status
      : 'failed';
  return { ...(verification || {}), status, checks };
}

function isCacheSensitiveFailure(result) {
  const checks =
    result && result.verification && Array.isArray(result.verification.checks)
      ? result.verification.checks
      : [];
  return checks.some(
    (check) =>
      (check.status === 'failed' || check.status === 'timeout') &&
      CACHE_SENSITIVE_CHECKS.has(check.name)
  );
}

function summarizeVerificationFailure(result) {
  const checks =
    result && result.verification && Array.isArray(result.verification.checks)
      ? result.verification.checks
      : [];
  const failed = checks.filter((check) => check.status === 'failed' || check.status === 'timeout');
  if (failed.length > 0) {
    return failed.map((check) => `${check.name}: ${check.detail || check.status}`).join('；');
  }
  return (result && result.error && result.error.message) || '站点核验失败';
}

async function locateTriggeredRun({
  gh,
  listRuns,
  ctx,
  deps,
  supportsTracking,
  trackingId,
  knownRunIds,
  branch,
  expectedSha,
}) {
  const deadline = Date.now() + ctx.config.waitTimeoutMs;
  let interval = ctx.config.pollIntervalMs;
  const known = new Set((knownRunIds || []).map((id) => String(id)));
  while (true) {
    const listResult = listRuns();
    if (listResult.status === 0) {
      const data = parseJsonSafe(listResult.stdout);
      const runs = data && Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
      const candidates = supportsTracking
        ? runs.filter(
            (item) =>
              item &&
              typeof item.display_title === 'string' &&
              item.display_title.includes(trackingId)
          )
        : runs.filter(
            (item) =>
              item &&
              item.id !== undefined &&
              !known.has(String(item.id)) &&
              (item.event === undefined || item.event === 'workflow_dispatch')
          );
      if (candidates.length > 1) {
        return {
          conflict: {
            code: 'ambiguous_run',
            message: `找到 ${candidates.length} 个候选运行，无法唯一关联本次触发`,
            nextAction: '在 Actions 页面确认本次运行 ID 后手动核对，避免误用其他运行',
          },
        };
      }
      if (candidates.length === 1) {
        const run = candidates[0];
        if (run.head_branch && run.head_branch !== branch) {
          return {
            conflict: {
              code: 'wrong_branch',
              message: `关联运行 #${run.id} 位于分支 ${run.head_branch}，期望 ${branch}`,
              nextAction: '检查触发分支与工作流，确认后重试',
            },
          };
        }
        if (run.head_sha && run.head_sha !== expectedSha) {
          return {
            conflict: {
              code: 'commit_mismatch',
              message: `关联运行 #${run.id} 提交为 ${String(run.head_sha).slice(0, 12)}，期望 ${expectedSha.slice(0, 12)}`,
              nextAction: '目标分支在触发前后发生变化；核对分支后重试',
            },
          };
        }
        return { run };
      }
    } else if (!isTransientFailure(listResult)) {
      return { error: ghBlocker(listResult, '查询工作流运行') };
    }
    if (Date.now() >= deadline) return { timeout: true };
    await deps.sleep(interval);
    interval = nextPollInterval(interval, ctx.config.pollIntervalMs);
  }
}

async function waitForRun({ gh, deps, ctx, runId, repoPath, branch, expectedSha }) {
  const deadline = Date.now() + ctx.config.waitTimeoutMs;
  let interval = ctx.config.pollIntervalMs;
  while (true) {
    const runResult = gh(['api', `${repoPath}/actions/runs/${runId}`]);
    if (runResult.status !== 0) {
      if (isTransientFailure(runResult)) {
        if (Date.now() >= deadline) return { timeout: true };
        await deps.sleep(interval);
        interval = nextPollInterval(interval, ctx.config.pollIntervalMs);
        continue;
      }
      return { error: ghBlocker(runResult, `读取工作流运行 #${runId}`) };
    }
    const run = parseJsonSafe(runResult.stdout);
    if (!run || typeof run !== 'object') {
      return {
        error: {
          status: 'failed',
          code: 'invalid_response',
          message: `读取工作流运行 #${runId}：响应无效`,
          nextAction: '重试',
          retryable: true,
        },
      };
    }
    if (run.head_branch && run.head_branch !== branch) {
      return {
        conflict: {
          code: 'wrong_branch',
          message: `运行 #${runId} 位于分支 ${run.head_branch}，期望 ${branch}`,
          nextAction: '检查触发分支与工作流，确认后重试',
        },
      };
    }
    if (run.head_sha && run.head_sha !== expectedSha) {
      return {
        conflict: {
          code: 'commit_mismatch',
          message: `运行 #${runId} 提交为 ${String(run.head_sha).slice(0, 12)}，期望 ${expectedSha.slice(0, 12)}`,
          nextAction: '目标分支在触发前后发生变化；核对分支后重试',
        },
      };
    }
    if (run.status === 'completed') return { run };
    if (Date.now() >= deadline) return { timeout: true, run };
    await deps.sleep(interval);
    interval = nextPollInterval(interval, ctx.config.pollIntervalMs);
  }
}

async function applyGithubPages(ctx, discovery, deps) {
  const steps = discovery.steps.map((step) => ({ ...step }));
  const changes = [];
  const skipped = [];
  const risks = discovery.risks.slice();
  const gh = (args) => deps.runGh(args, { timeoutMs: ctx.config.timeoutMs });

  const pushStep = (name, status, detail) => {
    const entry = { name, status };
    if (detail) entry.detail = detail;
    steps.push(entry);
    if (typeof ctx.recordStep === 'function') ctx.recordStep(name, status, detail);
  };

  const finish = (fields) => {
    const result = createResult({
      target: 'github-pages',
      mode: 'apply',
      status: fields.status,
      operationId: ctx.operationId,
      steps,
      changes,
      skipped,
      risks,
      url: fields.url === undefined ? null : fields.url,
      built: Boolean(fields.built),
      deployed: Boolean(fields.deployed),
      verification: fields.verification || { status: 'not_run' },
      nextAction: fields.nextAction === undefined ? null : fields.nextAction,
      retryable: Boolean(fields.retryable),
      error: fields.error,
    });
    return { result, exitCode: exitCodeForStatus(result.status) };
  };

  const failWithBlocker = (name, context, ghResult) => {
    const info = ghBlocker(ghResult, context);
    pushStep(name, 'failed', info.message);
    return finish({
      status: info.status,
      nextAction: info.nextAction,
      retryable: info.retryable,
      error: { code: info.code, message: info.message, retryable: info.retryable },
    });
  };

  if (discovery.blocker) {
    const blocker = discovery.blocker;
    return finish({
      status: blocker.status,
      nextAction: blocker.nextAction,
      retryable: blocker.retryable,
      error: { code: blocker.code, message: blocker.message, retryable: blocker.retryable },
    });
  }

  const repoPath = `repos/${discovery.targetOwner}/${discovery.targetRepo}`;
  const branch = ctx.config.branch || 'main';
  const resource = discovery.resource;

  // 1. Pages 来源
  let pagesUrl = resource.pagesUrl || null;
  if (resource.pagesState === 'missing' || resource.pagesState === 'legacy') {
    if (!resource.permissions || !resource.permissions.admin) {
      pushStep('configure_pages', 'failed', '配置 Pages 来源需要仓库 admin 权限');
      return finish({
        status: 'needs_auth',
        nextAction:
          '使用有 admin 权限的 GitHub 账号，或在仓库 Settings → Pages 手动把 Source 设为 GitHub Actions 后重试',
        error: {
          code: 'permission_denied',
          message: '配置 Pages 来源需要仓库 admin 权限',
          retryable: false,
        },
      });
    }
    const create = resource.pagesState === 'missing';
    const method = create ? 'POST' : 'PUT';
    const context = create ? '创建 GitHub Pages 站点' : '切换 Pages 来源为 GitHub Actions';
    let response = gh([
      'api',
      '--method',
      method,
      `${repoPath}/pages`,
      '-f',
      'build_type=workflow',
    ]);
    if (response.status !== 0) {
      if (create && classifyGhFailure(response).kind === 'already_exists') {
        // 并发或上次响应丢失时站点可能已创建，按服务端事实继续
        response = { status: 0 };
      } else {
        return failWithBlocker('configure_pages', context, response);
      }
    }
    const readResult = gh(['api', `${repoPath}/pages`]);
    if (readResult.status !== 0) {
      return failWithBlocker('configure_pages', '读取 Pages 配置', readResult);
    }
    const pages = parseJsonSafe(readResult.stdout);
    if (!pages || typeof pages !== 'object' || pages.build_type !== 'workflow') {
      pushStep('configure_pages', 'failed', 'Pages 来源未能切换为 GitHub Actions');
      return finish({
        status: 'failed',
        nextAction: '在仓库 Settings → Pages 手动确认 Source 为 GitHub Actions 后重试',
        retryable: true,
        error: {
          code: 'pages_source_not_workflow',
          message: 'Pages 来源未能切换为 GitHub Actions',
          retryable: true,
        },
      });
    }
    if (typeof pages.html_url === 'string' && pages.html_url) pagesUrl = pages.html_url;
    changes.push({
      kind: create ? 'create_pages_site' : 'switch_pages_source',
      resource: resource.repository,
      description: create
        ? '创建 GitHub Pages 站点并将来源设为 GitHub Actions'
        : '将 Pages 来源切换为 GitHub Actions',
      requiresAuthorization: true,
      requiresAdmin: true,
      costRisk: create
        ? resource.visibility !== 'public'
          ? '私有仓库的 Pages 可用性与费用取决于账号计划'
          : 'none'
        : 'none',
    });
    pushStep(
      'configure_pages',
      'ok',
      `Pages 来源已设为 GitHub Actions${pagesUrl ? `（${pagesUrl}）` : ''}`
    );
    ctx.recordResource({ kind: 'pages_site', id: pagesUrl || resource.repository });
  } else {
    pushStep('configure_pages', 'skipped', 'Pages 来源已是 GitHub Actions');
    skipped.push({ name: 'configure_pages', reason: 'Pages 来源已是 GitHub Actions' });
  }

  // 2. 启用工作流
  if (resource.workflowState !== 'active') {
    const workflowId = resource.workflowId || WORKFLOW_FILE;
    const enableResult = gh([
      'api',
      '--method',
      'PUT',
      `${repoPath}/actions/workflows/${encodeURIComponent(String(workflowId))}/enable`,
    ]);
    if (enableResult.status !== 0) {
      return failWithBlocker('enable_workflow', '启用部署工作流', enableResult);
    }
    const workflowRead = gh(['api', `${repoPath}/actions/workflows/deploy.yml`]);
    if (workflowRead.status !== 0) {
      return failWithBlocker('enable_workflow', '读取工作流状态', workflowRead);
    }
    const workflow = parseJsonSafe(workflowRead.stdout);
    if (!workflow || workflow.state !== 'active') {
      pushStep(
        'enable_workflow',
        'failed',
        `工作流状态仍为 ${workflow && workflow.state ? workflow.state : '未知'}`
      );
      return finish({
        status: 'needs_auth',
        nextAction: '在仓库 Actions 页面确认 Actions 已启用且工作流未被禁用后重试',
        error: { code: 'workflow_not_enabled', message: '部署工作流未能启用', retryable: false },
      });
    }
    changes.push({
      kind: 'enable_workflow',
      resource: WORKFLOW_FILE,
      description: `启用 ${WORKFLOW_NAME} 工作流`,
      requiresAuthorization: true,
      requiresAdmin: true,
      costRisk: 'none',
    });
    pushStep('enable_workflow', 'ok', `已启用 ${WORKFLOW_NAME} 工作流`);
  } else {
    pushStep('enable_workflow', 'skipped', '工作流已启用');
    skipped.push({ name: 'enable_workflow', reason: '工作流已启用' });
  }

  // 3. ENABLE_GITHUB_PAGES 开关
  if (resource.variableValue === 'false') {
    if (!ctx.config.enablePages) {
      pushStep('enable_pages_variable', 'failed', 'ENABLE_GITHUB_PAGES=false 会跳过部署');
      return finish({
        status: 'conflict',
        nextAction:
          '确认需要 GitHub Pages 后加 --enable-pages 或手动把变量设为 true；只用第三方托管时无需此步骤',
        error: {
          code: 'pages_disabled',
          message: '仓库变量 ENABLE_GITHUB_PAGES=false 会跳过部署',
          retryable: false,
        },
      });
    }
    const patchResult = gh([
      'api',
      '--method',
      'PATCH',
      `${repoPath}/actions/variables/ENABLE_GITHUB_PAGES`,
      '-f',
      'name=ENABLE_GITHUB_PAGES',
      '-f',
      'value=true',
    ]);
    if (patchResult.status !== 0) {
      return failWithBlocker('enable_pages_variable', '设置 ENABLE_GITHUB_PAGES', patchResult);
    }
    const variableRead = gh(['api', `${repoPath}/actions/variables/ENABLE_GITHUB_PAGES`]);
    if (variableRead.status !== 0) {
      return failWithBlocker('enable_pages_variable', '读取 ENABLE_GITHUB_PAGES', variableRead);
    }
    const variable = parseJsonSafe(variableRead.stdout);
    if (!variable || String(variable.value).trim().toLowerCase() === 'false') {
      pushStep('enable_pages_variable', 'failed', 'ENABLE_GITHUB_PAGES 仍为 false');
      return finish({
        status: 'failed',
        nextAction: '在仓库变量中手动设为 true 后重试',
        retryable: true,
        error: {
          code: 'pages_variable_not_updated',
          message: 'ENABLE_GITHUB_PAGES 仍为 false',
          retryable: true,
        },
      });
    }
    changes.push({
      kind: 'enable_pages_variable',
      resource: 'ENABLE_GITHUB_PAGES',
      description: '将仓库变量 ENABLE_GITHUB_PAGES 设为 true',
      requiresAuthorization: true,
      requiresAdmin: true,
      costRisk: 'none',
    });
    pushStep('enable_pages_variable', 'ok', 'ENABLE_GITHUB_PAGES 已设为 true');
  } else {
    pushStep('enable_pages_variable', 'skipped', 'ENABLE_GITHUB_PAGES 未禁用 GitHub Pages');
    skipped.push({
      name: 'enable_pages_variable',
      reason: 'ENABLE_GITHUB_PAGES 未禁用 GitHub Pages',
    });
  }

  // 4. 触发前检查目标与预期提交
  const branchResult = gh(['api', `${repoPath}/branches/${encodeURIComponent(branch)}`]);
  if (branchResult.status !== 0) {
    return failWithBlocker('inspect_trigger_target', `读取分支 ${branch}`, branchResult);
  }
  const branchData = parseJsonSafe(branchResult.stdout);
  const expectedSha =
    branchData && branchData.commit && typeof branchData.commit.sha === 'string'
      ? branchData.commit.sha
      : null;
  if (!expectedSha) {
    pushStep('inspect_trigger_target', 'failed', '目标分支缺少提交信息');
    return finish({
      status: 'failed',
      nextAction: '确认目标分支存在且有提交后重试',
      retryable: true,
      error: {
        code: 'invalid_branch_response',
        message: `分支 ${branch} 缺少提交信息`,
        retryable: true,
      },
    });
  }
  const localGit = discovery.git && discovery.git.available ? discovery.git : null;
  if (
    localGit &&
    localGit.branch === branch &&
    localGit.commit &&
    localGit.commit !== expectedSha
  ) {
    pushStep(
      'inspect_trigger_target',
      'failed',
      `本地提交 ${localGit.commit.slice(0, 12)} 与远端 ${branch} ${expectedSha.slice(0, 12)} 不一致`
    );
    return finish({
      status: 'conflict',
      nextAction: '先推送本地提交或切换到与远端一致的提交后重试；工作流只构建远端分支',
      error: {
        code: 'local_commit_not_pushed',
        message: `本地提交与远端 ${branch} 不一致`,
        retryable: false,
      },
    });
  }
  if (localGit && localGit.dirty) {
    risks.push('本地工作树有未提交改动，不会包含在本次远端部署中');
  }
  pushStep(
    'inspect_trigger_target',
    'ok',
    `目标 ${resource.repository}@${branch}，预期提交 ${expectedSha.slice(0, 12)}`
  );

  // 5. 查找同一操作的已有运行，没有才触发
  let run = null;
  const trackingId = ctx.operationId;
  const supportsTracking = resource.workflowSupportsTracking !== false;
  const listRuns = () =>
    gh([
      'api',
      `${repoPath}/actions/workflows/deploy.yml/runs?event=workflow_dispatch&per_page=30`,
    ]);

  if (supportsTracking) {
    const listResult = listRuns();
    if (listResult.status !== 0) {
      return failWithBlocker('trigger_workflow_run', '查询工作流运行', listResult);
    }
    const list = parseJsonSafe(listResult.stdout);
    const runs = list && Array.isArray(list.workflow_runs) ? list.workflow_runs : [];
    const matches = runs.filter(
      (item) =>
        item && typeof item.display_title === 'string' && item.display_title.includes(trackingId)
    );
    const reusable = matches.filter(
      (item) => item.status !== 'completed' || item.conclusion === 'success'
    );
    if (reusable.length > 1) {
      pushStep('trigger_workflow_run', 'failed', `找到 ${reusable.length} 个同一操作标识的运行`);
      return finish({
        status: 'conflict',
        nextAction: '在 Actions 页面确认并取消多余运行后重试',
        error: {
          code: 'ambiguous_run',
          message: '同一操作标识对应多个运行，无法唯一关联',
          retryable: false,
        },
      });
    }
    if (reusable.length === 1) run = reusable[0];
  } else if (ctx.state && Array.isArray(ctx.state.resources)) {
    const previous = ctx.state.resources.find((item) => item.kind === 'workflow_run');
    if (previous && previous.id) {
      const runResult = gh(['api', `${repoPath}/actions/runs/${previous.id}`]);
      if (runResult.status === 0) {
        const data = parseJsonSafe(runResult.stdout);
        if (
          data &&
          data.head_branch === branch &&
          data.head_sha === expectedSha &&
          (data.status !== 'completed' || data.conclusion === 'success')
        ) {
          run = data;
        }
      }
    }
    if (!run) {
      const pending = ctx.state.resources.find((item) => item.kind === 'pending_run_lookup');
      const parsed = pending && pending.detail ? parseJsonSafe(pending.detail) : null;
      if (parsed && Array.isArray(parsed.knownRunIds)) {
        const listResult = listRuns();
        if (listResult.status === 0) {
          const data = parseJsonSafe(listResult.stdout);
          const runs = data && Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
          const known = new Set(parsed.knownRunIds.map((id) => String(id)));
          const candidates = runs.filter(
            (item) =>
              item &&
              item.id !== undefined &&
              !known.has(String(item.id)) &&
              (item.event === undefined || item.event === 'workflow_dispatch') &&
              (!parsed.branch || item.head_branch === parsed.branch) &&
              (!parsed.expectedSha || item.head_sha === parsed.expectedSha)
          );
          if (candidates.length === 1) run = candidates[0];
        }
      }
    }
  }

  if (run) {
    pushStep('trigger_workflow_run', 'skipped', `沿用同一操作标识的运行 #${run.id}`);
    skipped.push({ name: 'trigger_workflow_run', reason: `沿用已有运行 #${run.id}` });
  } else {
    let knownRunIds = [];
    if (!supportsTracking) {
      const before = listRuns();
      if (before.status !== 0) {
        return failWithBlocker('trigger_workflow_run', '查询工作流运行', before);
      }
      const beforeData = parseJsonSafe(before.stdout);
      const beforeRuns =
        beforeData && Array.isArray(beforeData.workflow_runs) ? beforeData.workflow_runs : [];
      knownRunIds = beforeRuns.map((item) => item && item.id).filter(Boolean);
    }
    const dispatchArgs = [
      'workflow',
      'run',
      String(resource.workflowId || WORKFLOW_FILE),
      '--repo',
      `${discovery.targetOwner}/${discovery.targetRepo}`,
      '--ref',
      branch,
    ];
    if (supportsTracking) dispatchArgs.push('-f', `tracking_id=${trackingId}`);
    const dispatchResult = gh(dispatchArgs);
    if (dispatchResult.status !== 0) {
      return failWithBlocker('trigger_workflow_run', '触发部署工作流', dispatchResult);
    }
    changes.push({
      kind: 'trigger_workflow_run',
      resource: `${resource.repository}@${branch}`,
      commit: expectedSha,
      description: `在 ${branch} 分支手动运行 ${WORKFLOW_NAME} 工作流（提交 ${expectedSha.slice(0, 12)}）`,
      requiresAuthorization: true,
      costRisk: 'none',
    });
    if (!supportsTracking) {
      ctx.recordResource({
        kind: 'pending_run_lookup',
        id: trackingId,
        detail: JSON.stringify({ knownRunIds, expectedSha, branch }),
      });
    }
    pushStep(
      'trigger_workflow_run',
      'ok',
      `已触发 ${WORKFLOW_NAME}（${branch}@${expectedSha.slice(0, 12)}）`
    );

    const located = await locateTriggeredRun({
      gh,
      listRuns,
      ctx,
      deps,
      supportsTracking,
      trackingId,
      knownRunIds,
      branch,
      expectedSha,
    });
    if (located.error) {
      pushStep('locate_workflow_run', 'failed', located.error.message);
      return finish({
        status: located.error.status,
        nextAction: located.error.nextAction,
        retryable: located.error.retryable,
        error: {
          code: located.error.code,
          message: located.error.message,
          retryable: located.error.retryable,
        },
      });
    }
    if (located.conflict) {
      pushStep('locate_workflow_run', 'failed', located.conflict.message);
      return finish({
        status: 'conflict',
        nextAction: located.conflict.nextAction,
        error: {
          code: located.conflict.code,
          message: located.conflict.message,
          retryable: false,
        },
      });
    }
    if (located.timeout) {
      pushStep('locate_workflow_run', 'failed', '等待工作流运行出现超时');
      return finish({
        status: 'timeout',
        nextAction: '用相同参数重跑 apply；会按操作标识或已记录列表继续查找同一运行，不会重复触发',
        retryable: true,
        error: { code: 'run_locate_timeout', message: '等待工作流运行出现超时', retryable: true },
      });
    }
    run = located.run;
    pushStep(
      'locate_workflow_run',
      'ok',
      `关联运行 #${run.id}（${run.head_branch || branch}@${String(run.head_sha || expectedSha).slice(0, 12)}）`
    );
    ctx.recordResource({
      kind: 'workflow_run',
      id: String(run.id),
      detail: `${branch}@${expectedSha}`,
    });
  }

  if (run.head_branch && run.head_branch !== branch) {
    pushStep('validate_workflow_run', 'failed', `运行 #${run.id} 位于分支 ${run.head_branch}`);
    return finish({
      status: 'conflict',
      nextAction: '检查触发分支与工作流，确认后重试',
      error: {
        code: 'wrong_branch',
        message: `运行 #${run.id} 位于分支 ${run.head_branch}，期望 ${branch}`,
        retryable: false,
      },
    });
  }
  if (run.head_sha && run.head_sha !== expectedSha) {
    pushStep('validate_workflow_run', 'failed', `运行 #${run.id} 提交与预期不一致`);
    return finish({
      status: 'conflict',
      nextAction: '目标分支在触发前后发生变化；核对分支后重试',
      error: {
        code: 'commit_mismatch',
        message: `运行 #${run.id} 提交为 ${String(run.head_sha).slice(0, 12)}，期望 ${expectedSha.slice(0, 12)}`,
        retryable: false,
      },
    });
  }

  // 6. 等待运行完成
  let finalRun = run;
  if (run.status !== 'completed') {
    const waited = await waitForRun({
      gh,
      deps,
      ctx,
      runId: run.id,
      repoPath,
      branch,
      expectedSha,
    });
    if (waited.error) {
      pushStep('wait_workflow_run', 'failed', waited.error.message);
      return finish({
        status: waited.error.status,
        nextAction: waited.error.nextAction,
        retryable: waited.error.retryable,
        error: {
          code: waited.error.code,
          message: waited.error.message,
          retryable: waited.error.retryable,
        },
      });
    }
    if (waited.conflict) {
      pushStep('wait_workflow_run', 'failed', waited.conflict.message);
      return finish({
        status: 'conflict',
        nextAction: waited.conflict.nextAction,
        error: {
          code: waited.conflict.code,
          message: waited.conflict.message,
          retryable: false,
        },
      });
    }
    if (waited.timeout) {
      pushStep('wait_workflow_run', 'failed', `等待运行 #${run.id} 超时`);
      return finish({
        status: 'timeout',
        nextAction: '用相同参数重跑 apply 继续等待同一运行，不会重复触发',
        retryable: true,
        error: {
          code: 'run_wait_timeout',
          message: '等待工作流运行完成超时',
          retryable: true,
        },
      });
    }
    finalRun = waited.run;
    pushStep('wait_workflow_run', 'ok', `运行 #${finalRun.id} 完成（${finalRun.conclusion}）`);
  } else {
    pushStep(
      'wait_workflow_run',
      'skipped',
      `运行 #${finalRun.id} 已完成（${finalRun.conclusion || '未知'}）`
    );
    skipped.push({ name: 'wait_workflow_run', reason: '运行已完成' });
  }

  if (finalRun.conclusion === 'cancelled') {
    return finish({
      status: 'failed',
      nextAction: '工作流运行已取消；确认后在相同参数下重跑 apply 重新触发',
      retryable: true,
      error: {
        code: 'run_cancelled',
        message: `工作流运行 #${finalRun.id} 已取消`,
        retryable: true,
      },
    });
  }
  if (finalRun.conclusion !== 'success') {
    return finish({
      status: 'failed',
      nextAction: `查看运行 #${finalRun.id} 日志修复后重试`,
      retryable: true,
      error: {
        code: 'run_failed',
        message: `工作流运行 #${finalRun.id} 结论为 ${finalRun.conclusion || '未知'}`,
        retryable: true,
      },
    });
  }

  // 7. 核对 build/deploy 作业
  const jobsResult = gh(['api', `${repoPath}/actions/runs/${finalRun.id}/jobs`]);
  if (jobsResult.status !== 0) {
    return failWithBlocker('inspect_run_jobs', '读取工作流作业', jobsResult);
  }
  const jobsData = parseJsonSafe(jobsResult.stdout);
  const jobs = jobsData && Array.isArray(jobsData.jobs) ? jobsData.jobs : [];
  const buildJob = jobs.find((job) => job && job.name === 'build');
  const deployJob = jobs.find((job) => job && job.name === 'deploy');
  const built = Boolean(buildJob && buildJob.conclusion === 'success');
  if (!deployJob || deployJob.conclusion !== 'success') {
    const detail = !deployJob
      ? '本次运行没有 deploy 作业（可能 ENABLE_GITHUB_PAGES=false 或非 main 分支）'
      : `deploy 作业结论为 ${deployJob.conclusion || '未知'}`;
    pushStep('inspect_run_jobs', 'failed', detail);
    return finish({
      status: 'failed',
      built,
      deployed: false,
      nextAction:
        '确认 ENABLE_GITHUB_PAGES 不为 false 且目标分支为 main 后重试；跳过部署不代表已上线',
      retryable: true,
      error: { code: 'deploy_job_not_run', message: detail, retryable: true },
    });
  }
  pushStep('inspect_run_jobs', 'ok', 'build 与 deploy 作业成功');

  // 8. 解析部署地址：优先 deploy 作业输出，其次 Pages API
  let deployUrl =
    deployJob.outputs && typeof deployJob.outputs.page_url === 'string'
      ? deployJob.outputs.page_url.trim()
      : null;
  if (!deployUrl) {
    const pagesRead = gh(['api', `${repoPath}/pages`]);
    if (pagesRead.status !== 0) {
      return failWithBlocker('resolve_deploy_url', '读取 Pages 地址', pagesRead);
    }
    const pagesData = parseJsonSafe(pagesRead.stdout);
    deployUrl =
      pagesData && typeof pagesData.html_url === 'string' ? pagesData.html_url.trim() : null;
  }
  if (!deployUrl || !/^https?:\/\//i.test(deployUrl)) {
    pushStep('resolve_deploy_url', 'failed', '未取得有效部署地址');
    return finish({
      status: 'failed',
      built,
      deployed: true,
      nextAction: '在仓库 Settings → Pages 查看站点地址后运行 npm run verify -- --url <地址>',
      retryable: true,
      error: { code: 'missing_deploy_url', message: '未取得有效部署地址', retryable: true },
    });
  }
  pushStep('resolve_deploy_url', 'ok', deployUrl);
  ctx.recordResource({ kind: 'pages_site', id: deployUrl });

  // 9. 核验站点与来源提交，旧缓存限时复核
  const expectedVersion = readRepoPackageVersion(ctx.repoRoot);
  const verifyConfig = {
    url: deployUrl,
    page: ctx.config.page || deps.verifyPage || 'bookmarks',
    query: ctx.config.query || deps.verifyQuery || 'zhihu',
    expectVersion: expectedVersion,
    expectIndexVersion: null,
    expectCommit: null,
    skipBrowser: false,
    requireBrowser: false,
    timeoutMs: ctx.config.timeoutMs,
  };
  const attempts = Math.max(1, deps.verifyRecheckAttempts || VERIFY_RECHECK_ATTEMPTS);
  const recheckDelayMs =
    typeof deps.recheckDelayMs === 'number' ? deps.recheckDelayMs : DEFAULT_RECHECK_DELAY_MS;
  let verifyOutcome = null;
  let sourceCheck = null;
  let verification = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    verifyOutcome = await verifySite(verifyConfig, {
      fetchImpl: deps.fetchImpl,
      browserCheck: deps.browserCheck,
    });
    sourceCheck = checkSourceCommit({
      gh,
      repoPath,
      run: finalRun,
      manifest: verifyOutcome.manifest,
      expectedSha,
    });
    verification = withSourceCheck(verifyOutcome.result.verification, sourceCheck);
    const cacheFailure =
      verifyOutcome.exitCode !== 0 && isCacheSensitiveFailure(verifyOutcome.result);
    const staleFailure = sourceCheck.status !== 'ok' && sourceCheck.code === 'stale_artifact';
    if ((!cacheFailure && !staleFailure) || attempt === attempts) break;
    await deps.sleep(recheckDelayMs);
  }

  const sourceOk = sourceCheck.status === 'ok';
  const verificationStatus =
    sourceOk && verifyOutcome.result.verification.status === 'verified'
      ? 'verified'
      : sourceOk && verifyOutcome.result.verification.status === 'partial'
        ? 'partial'
        : 'failed';
  const finalVerification = { ...verification, status: verificationStatus };

  if (verifyOutcome.exitCode === 0 && sourceOk) {
    const partial = verifyOutcome.result.status === 'partial';
    pushStep(
      'verify_site',
      'ok',
      partial ? 'HTTP 与来源提交核验通过，浏览器验收未完成' : '站点核验通过'
    );
    return finish({
      status: partial ? 'partial' : 'ok',
      url: deployUrl,
      built,
      deployed: true,
      verification: finalVerification,
      nextAction: partial
        ? '浏览器验收未完成；安装 Playwright 后重跑 verify，或加 --require-browser 要求完整验收'
        : null,
      retryable: false,
    });
  }

  if (!sourceOk) {
    pushStep('verify_site', 'failed', sourceCheck.detail);
    return finish({
      status: 'verification_failed',
      url: deployUrl,
      built,
      deployed: true,
      verification: finalVerification,
      nextAction: sourceCheck.nextAction || '稍后重跑 verify 复核线上产物',
      retryable: true,
      error: {
        code: sourceCheck.code || 'source_commit_mismatch',
        message: sourceCheck.detail,
        retryable: true,
      },
    });
  }

  const verifyTimeout = verifyOutcome.exitCode === 7;
  const summary = summarizeVerificationFailure(verifyOutcome.result);
  pushStep('verify_site', 'failed', summary);
  return finish({
    status: verifyTimeout ? 'timeout' : 'verification_failed',
    url: deployUrl,
    built,
    deployed: true,
    verification: finalVerification,
    nextAction: verifyTimeout
      ? '部署已完成但站点核验超时；检查网络后重跑 apply 或 npm run verify，不会重复触发'
      : verifyOutcome.result.nextAction || '根据失败检查项修复后重跑 verify',
    retryable: Boolean(verifyOutcome.result.retryable),
    error: {
      code: verifyTimeout ? 'verify_timeout' : 'verification_failed',
      message: summary,
      retryable: Boolean(verifyOutcome.result.retryable),
    },
  });
}

function createGithubPagesAdapter(options = {}) {
  const runGh = options.runGh || defaultRunGh;
  const deps = {
    runGh,
    fetchImpl: options.fetchImpl,
    browserCheck: options.browserCheck,
    sleep:
      typeof options.sleep === 'function'
        ? options.sleep
        : (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    recheckDelayMs: options.recheckDelayMs,
    verifyRecheckAttempts: options.verifyRecheckAttempts,
    verifyPage: options.verifyPage,
    verifyQuery: options.verifyQuery,
  };
  return {
    id: 'github-pages',
    supportsPlan: true,
    supportsApply: true,
    async discover(ctx) {
      return discoverGithubPages(ctx, runGh);
    },
    async plan(ctx, discovery) {
      return planGithubPages(ctx, discovery);
    },
    async apply(ctx, discovery) {
      return applyGithubPages(ctx, discovery, deps);
    },
  };
}

module.exports = {
  createGithubPagesAdapter,
  classifyGhFailure,
  parseRepoFromRemote,
  predictedPagesUrl,
  PROBE_ORDER,
  WORKFLOW_FILE,
};
