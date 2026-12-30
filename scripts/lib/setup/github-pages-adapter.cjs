'use strict';

const { EXIT_CODES, exitCodeForStatus } = require('./exit-codes.cjs');
const { createResult } = require('./result.cjs');
const { discoverCommon, sanitizeRemoteUrl } = require('./discover.cjs');
const { runProcessSync } = require('./process.cjs');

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
        nextAction: '安装 GitHub CLI 并运行 gh auth login 后重试只读计划',
        retryable: false,
      };
    case 'auth':
      return {
        status: 'needs_auth',
        code: 'not_authenticated',
        message: `${context}：尚未登录 GitHub 或凭据无效`,
        nextAction: '运行 gh auth login 登录所选 GitHub 账号后重试只读计划',
        retryable: false,
      };
    case 'permission':
      return {
        status: 'needs_auth',
        code: 'permission_denied',
        message: `${context}：权限不足`,
        nextAction: '使用有权限的 GitHub 账号，或请仓库管理员授权后重试只读计划',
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
        nextAction: '等待限流窗口重置后重试只读计划',
        retryable: true,
      };
    case 'timeout':
      return {
        status: 'timeout',
        code: 'timeout',
        message: `${context}：请求超时`,
        nextAction: '检查网络后重试只读计划，或增大 --timeout',
        retryable: true,
      };
    case 'network':
      return {
        status: 'network_error',
        code: 'network_error',
        message: `${context}：无法连接 GitHub API`,
        nextAction: '检查网络或代理后重试只读计划',
        retryable: true,
      };
    default:
      return {
        status: 'failed',
        code: 'gh_failed',
        message: `${context}：gh 命令失败`,
        nextAction: '运行 gh auth status 检查 GitHub CLI 状态后重试只读计划',
        retryable: true,
      };
  }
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
    workflowState: null,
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
      `安装 ${common.node.required || 'package.json engines 要求的'} 或更高版本 Node.js 后重试只读计划`,
      false
    );
  }
  if (common.lockfile.status !== 'ok') {
    return finishBlocked(
      'invalid',
      'missing_lockfile',
      common.lockfile.detail,
      '恢复 package-lock.json 后重试只读计划',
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
      '使用 --repo owner/name 指定仓库，或为 git origin 配置 GitHub 远端后重试只读计划',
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
      nextAction: '重试只读计划',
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
      nextAction: '重试只读计划',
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
  if (!permissions.admin && !permissions.push) {
    return blockedAt(1, 'inspect_repository', {
      status: 'needs_auth',
      code: 'permission_denied',
      message: `读取仓库 ${resource.repository}：权限不足，需要仓库写权限`,
      nextAction: '使用有写权限的 GitHub 账号，或请仓库管理员授权后重试只读计划',
      retryable: false,
    });
  }
  if (repo.archived) {
    return blockedAt(1, 'inspect_repository', {
      status: 'conflict',
      code: 'repository_archived',
      message: `仓库 ${resource.repository} 已归档，无法配置 Pages 与 Actions`,
      nextAction: '取消归档或改用其他仓库后重试只读计划',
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

  // 探测 2：确认目标仓库是 MeNav 项目且带有部署工作流
  const packageResult = gh(['api', `repos/${targetOwner}/${targetRepo}/contents/package.json`]);
  if (packageResult.status !== 0) {
    const info = ghBlocker(packageResult, `读取 ${resource.repository} 的 package.json`);
    if (info.code === 'target_not_found') {
      return blockedAt(2, 'inspect_repository_files', {
        status: 'conflict',
        code: 'name_conflict',
        message: `同名冲突：${resource.repository} 缺少 package.json，不是 MeNav 仓库`,
        nextAction: 'Fork 本仓库或用 --repo 指定 MeNav 仓库后重试只读计划',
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
      nextAction: 'Fork 本仓库或用 --repo 指定 MeNav 仓库后重试只读计划',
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
        message: `同名冲突：${resource.repository} 缺少 ${WORKFLOW_FILE}，无法使用 Build and Deploy Site 工作流`,
        nextAction: 'Fork 本仓库或选择包含部署工作流的仓库后重试只读计划',
        retryable: false,
      });
    }
    return blockedAt(2, 'inspect_repository_files', info);
  }
  steps.push({
    name: 'inspect_repository_files',
    status: 'ok',
    detail: `package.json 与 ${WORKFLOW_FILE} 属于 MeNav 仓库`,
  });

  // 探测 3：目标分支
  const branchResult = gh(['api', `repos/${targetOwner}/${targetRepo}/branches/${branch}`]);
  if (branchResult.status !== 0) {
    const info = ghBlocker(branchResult, `读取分支 ${branch}`);
    if (info.code === 'target_not_found') {
      info.message = `目标分支 ${branch} 不存在`;
      info.nextAction = '确认 --branch 或先推送目标分支后重试只读计划';
    }
    return blockedAt(3, 'inspect_branch', info);
  }
  steps.push({ name: 'inspect_branch', status: 'ok', detail: `目标分支 ${branch}` });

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
        nextAction: '在仓库 Actions 页面启用工作流后重试只读计划',
        retryable: false,
      });
    }
    return blockedAt(4, 'inspect_workflow', info);
  }
  const workflow = parseJsonSafe(workflowResult.stdout);
  const workflowState = workflow && typeof workflow.state === 'string' ? workflow.state : 'unknown';
  resource.workflowState = workflowState;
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
      return blockedAt(5, 'inspect_pages_variable', {
        status: 'conflict',
        code: 'pages_disabled',
        message: '仓库变量 ENABLE_GITHUB_PAGES=false 会跳过部署',
        nextAction:
          '确认是否需要 GitHub Pages；需要时在仓库变量中设为 true 后重试只读计划，否则改用其他托管',
        retryable: false,
      });
    }
    steps.push({
      name: 'inspect_pages_variable',
      status: 'ok',
      detail: `ENABLE_GITHUB_PAGES=${value || 'true'}`,
    });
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
        nextAction: '重试只读计划',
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
    changes.push({
      kind: 'install',
      command: 'npm ci',
      description: '部署前在本地安装依赖',
      requiresAuthorization: false,
      costRisk: 'none',
    });
  } else {
    skipped.push({ name: 'install', reason: '已有可用依赖' });
  }

  if (resource.pagesState === 'missing') {
    changes.push({
      kind: 'create_pages_site',
      resource: resource.repository,
      description: '创建 GitHub Pages 站点并将来源设为 GitHub Actions',
      requiresAuthorization: true,
      costRisk,
    });
  } else if (resource.pagesState === 'legacy') {
    changes.push({
      kind: 'switch_pages_source',
      resource: resource.repository,
      description: '将 Pages 来源从分支切换为 GitHub Actions',
      requiresAuthorization: true,
      costRisk,
    });
  } else {
    skipped.push({ name: 'create_pages_site', reason: 'Pages 来源已是 GitHub Actions' });
  }

  if (resource.workflowState !== 'active') {
    changes.push({
      kind: 'enable_workflow',
      resource: WORKFLOW_FILE,
      description: '启用 Build and Deploy Site 工作流',
      requiresAuthorization: true,
      costRisk: 'none',
    });
  } else {
    skipped.push({ name: 'enable_workflow', reason: '工作流已启用' });
  }

  changes.push({
    kind: 'trigger_workflow_run',
    resource: `${resource.repository}@${resource.branch}`,
    description: `在 ${resource.branch} 分支手动运行 Build and Deploy Site 工作流`,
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
        '核对计划与授权项后按 docs/install.md 配置并运行工作流；部署完成后运行 npm run verify 核对站点',
      retryable: false,
    }),
    exitCode: EXIT_CODES.OK,
  };
}

function createGithubPagesAdapter(options = {}) {
  const runGh = options.runGh || defaultRunGh;
  return {
    id: 'github-pages',
    supportsPlan: true,
    supportsApply: false,
    applyUnsupportedReason:
      'github-pages 目标当前只提供只读计划（--plan）；自动执行尚未接入，请按 docs/install.md 手动配置',
    async discover(ctx) {
      return discoverGithubPages(ctx, runGh);
    },
    async plan(ctx, discovery) {
      return planGithubPages(ctx, discovery);
    },
  };
}

module.exports = {
  createGithubPagesAdapter,
  classifyGhFailure,
  parseRepoFromRemote,
  predictedPagesUrl,
  PROBE_ORDER,
};
