const fs = require('node:fs');
const path = require('node:path');

const { computeIndexContentVersion } = require('../../scripts/lib/verify/site-verifier.cjs');

const repoRoot = path.resolve(__dirname, '..', '..');
const PACKAGE_CONTENT = Buffer.from(JSON.stringify({ name: 'menav', version: '2.0.0' })).toString(
  'base64'
);
const WORKFLOW_CONTENT = fs.readFileSync(
  path.join(repoRoot, '.github/workflows/deploy.yml'),
  'utf8'
);
const WORKFLOW_CONTENT_BASE64 = Buffer.from(WORKFLOW_CONTENT).toString('base64');

function ghOk(value) {
  return {
    status: 0,
    stdout: typeof value === 'string' ? value : JSON.stringify(value),
    stderr: '',
    timedOut: false,
    errorCode: null,
    signal: null,
  };
}

function ghError(stderr, extra = {}) {
  return {
    status: 1,
    stdout: '',
    stderr,
    timedOut: false,
    errorCode: null,
    signal: null,
    ...extra,
  };
}

function notFound() {
  return ghError('gh: Not Found (HTTP 404)');
}

function stripRun(run) {
  const { _statuses, _index, _conclusion, ...rest } = run;
  return rest;
}

function advanceRun(run) {
  if (run.status === 'completed') return run;
  const last = run._statuses.length - 1;
  if (run._index < last) {
    run._index += 1;
    run.status = run._statuses[run._index];
    if (run.status === 'completed') run.conclusion = run._conclusion;
  }
  return run;
}

function makeSiteFiles(options = {}) {
  const pageIds = options.pageIds || ['common', 'bookmarks'];
  const homePageId = 'common';
  const items = options.items || [
    {
      pageId: 'common',
      title: '知乎',
      description: '问答社区',
      url: 'https://www.zhihu.com/',
      icon: 'fas fa-link',
      type: 'site',
      searchText: '知乎 https://www.zhihu.com/',
    },
    {
      pageId: 'bookmarks',
      title: '示例书签',
      description: '示例',
      url: 'https://example.com/',
      icon: 'fas fa-link',
      type: 'site',
      searchText: '示例书签 示例',
    },
  ];
  const index = { schemaVersion: 1, items };
  const indexVersion = computeIndexContentVersion(index);
  const version = options.version || '2.0.0';
  const commit = options.commit === undefined ? 'a'.repeat(40) : options.commit;
  const manifest =
    options.manifest === undefined
      ? {
          schemaVersion: 1,
          buildId: 'abc123def456',
          version,
          commit,
          indexVersion,
        }
      : options.manifest;
  const config = {
    version,
    timestamp: '2026-01-01T00:00:00.000Z',
    searchIndexUrl: `./search-index.json?v=${indexVersion}`,
    data: {
      homePageId,
      pageRegistry: pageIds.map((id) => ({ id, name: id })),
      pageTemplates: {},
    },
  };
  const template = pageIds.includes('bookmarks')
    ? '<template data-page-template="bookmarks"><div class="page" id="bookmarks"></div></template>'
    : '';
  const html = [
    '<!doctype html><html><head>',
    `<script id="menav-runtime-config" type="application/json">${JSON.stringify(config)}</script>`,
    '<link rel="stylesheet" href="./assets/style.css?v=abc">',
    '<link rel="stylesheet" href="./assets/fonts/wenkai/style.css">',
    '<script src="./script.js?v=def" defer></script>',
    '</head><body>',
    `<div class="page active" id="${homePageId}"></div>`,
    template,
    '</body></html>',
  ].join('');
  const files = {
    'index.html': html,
    'assets/style.css': 'body{}',
    'script.js': 'void 0',
    'assets/fonts/wenkai/style.css': "@font-face{src:url('./files/a.woff2');}",
    'assets/fonts/wenkai/files/a.woff2': 'font-a',
    'search-index.json': JSON.stringify(index),
  };
  if (manifest !== null) files['menav-build.json'] = JSON.stringify(manifest);
  return { files, index, indexVersion, manifest, version };
}

function createGithubPagesMock(initial = {}) {
  const owner = initial.owner || 'o';
  const repoName = initial.repo || 'r';
  const repoFull = `${owner}/${repoName}`;
  const baseUrl = initial.baseUrl || `https://${owner}.github.io/${repoName}/`;
  const site = makeSiteFiles(initial.site || {});
  const state = {
    user: initial.user === undefined ? { login: 'tester' } : initial.user,
    repo:
      initial.repoInfo === undefined
        ? {
            full_name: repoFull,
            visibility: initial.visibility || 'public',
            private: (initial.visibility || 'public') !== 'public',
            default_branch: 'main',
            permissions: initial.permissions || { admin: true, push: true, pull: true },
            owner: { type: initial.ownerType || 'User' },
          }
        : initial.repoInfo,
    branch: initial.branch || 'main',
    branchSha: initial.branchSha || 'a'.repeat(40),
    workflowState: initial.workflowState || 'active',
    workflowId: initial.workflowId === undefined ? 1 : initial.workflowId,
    workflowContent:
      initial.workflowContent === undefined ? WORKFLOW_CONTENT_BASE64 : initial.workflowContent,
    packageContent: initial.packageContent || PACKAGE_CONTENT,
    variable: initial.variable === undefined ? null : initial.variable,
    pages:
      initial.pages === undefined ? { html_url: baseUrl, build_type: 'workflow' } : initial.pages,
    runs: (initial.runs || []).map((run) => ({
      ...run,
      _statuses: run._statuses || [run.status || 'completed'],
      _index: 0,
      _conclusion: run.conclusion || 'success',
    })),
    nextRunId: initial.nextRunId || 100,
    failures: [],
    calls: [],
    runBehavior: { ...(initial.runBehavior || {}) },
    compare: initial.compare,
    siteFiles: site.files,
  };

  function consumeFailure(key, method) {
    for (let index = 0; index < state.failures.length; index += 1) {
      const failure = state.failures[index];
      if (failure.method && failure.method.toUpperCase() !== method) continue;
      const matched =
        typeof failure.match === 'string'
          ? key.includes(failure.match)
          : failure.match instanceof RegExp
            ? failure.match.test(key)
            : false;
      if (!matched) continue;
      if (typeof failure.times === 'number') {
        if (failure.times <= 0) continue;
        failure.times -= 1;
      }
      if (typeof failure.after === 'function') failure.after();
      return { ...failure.response };
    }
    return null;
  }

  function createRun(ref, trackingId) {
    const behavior = state.runBehavior;
    if (behavior.dropDispatch) return null;
    const statuses = behavior.statuses || ['queued', 'in_progress', 'completed'];
    const runId = state.nextRunId;
    state.nextRunId += 1;
    const run = {
      id: runId,
      display_title: trackingId
        ? `Build and Deploy Site · ${trackingId}`
        : `Build and Deploy Site · ${ref}`,
      head_branch: behavior.headBranch || ref,
      head_sha: behavior.headSha || state.branchSha,
      status: statuses[0],
      conclusion: statuses[0] === 'completed' ? behavior.conclusion || 'success' : null,
      event: 'workflow_dispatch',
      created_at: new Date().toISOString(),
      _statuses: statuses,
      _index: 0,
      _conclusion: behavior.conclusion || 'success',
    };
    state.runs.push(run);
    return run;
  }

  function handleApi(pathArg, method, fields, query) {
    const pathname = pathArg.split('?')[0];
    const repoPath = `repos/${owner}/${repoName}`;

    if (pathname === 'user') {
      if (!state.user) return notFound();
      if (state.user.error) return state.user.error;
      return ghOk(state.user);
    }
    if (pathname === repoPath) {
      if (state.repo === null) return notFound();
      if (state.repo.error) return state.repo.error;
      return ghOk(state.repo);
    }
    if (pathname === `${repoPath}/contents/package.json`) {
      return ghOk({ content: state.packageContent, encoding: 'base64' });
    }
    if (pathname === `${repoPath}/contents/.github/workflows/deploy.yml`) {
      if (state.workflowContent === null) return notFound();
      return ghOk({ content: state.workflowContent, encoding: 'base64' });
    }
    if (pathname === `${repoPath}/branches/${state.branch}`) {
      if (state.branchMissing) return notFound();
      return ghOk({ name: state.branch, commit: { sha: state.branchSha } });
    }
    if (pathname === `${repoPath}/actions/workflows/deploy.yml`) {
      if (state.workflowMissing) return notFound();
      return ghOk({
        id: state.workflowId,
        state: state.workflowState,
        path: '.github/workflows/deploy.yml',
      });
    }
    const enableMatch = pathname.match(
      new RegExp(`^${repoPath}/actions/workflows/([^/]+)/enable$`)
    );
    if (enableMatch && method === 'PUT') {
      if (state.enableWorkflowError) return state.enableWorkflowError;
      state.workflowState = 'active';
      return ghOk({});
    }
    if (pathname === `${repoPath}/actions/variables/ENABLE_GITHUB_PAGES`) {
      if (method === 'PATCH') {
        if (state.variableUpdateError) return state.variableUpdateError;
        state.variable = fields.value === undefined ? state.variable : fields.value;
        return ghOk({});
      }
      if (state.variable === null || state.variable === undefined) return notFound();
      return ghOk({ name: 'ENABLE_GITHUB_PAGES', value: state.variable });
    }
    if (pathname === `${repoPath}/pages`) {
      if (method === 'POST' || method === 'PUT') {
        if (state.pagesWriteError) return state.pagesWriteError;
        if (method === 'POST' && state.pages && state.pagesRejectExisting !== false) {
          return ghError('gh: Validation Failed (HTTP 422): already exists');
        }
        state.pages = {
          html_url: state.pagesUrl || baseUrl,
          build_type: fields.build_type || 'workflow',
        };
        return ghOk({});
      }
      if (state.pagesError) return state.pagesError;
      if (!state.pages) return notFound();
      return ghOk(state.pages);
    }
    if (pathname === `${repoPath}/actions/workflows/deploy.yml/runs`) {
      const branchFilter = query.get('branch');
      const eventFilter = query.get('event');
      let runs = state.runs.slice();
      if (branchFilter) runs = runs.filter((run) => run.head_branch === branchFilter);
      if (eventFilter) runs = runs.filter((run) => run.event === eventFilter);
      return ghOk({ total_count: runs.length, workflow_runs: runs.map(stripRun) });
    }
    const runMatch = pathname.match(new RegExp(`^${repoPath}/actions/runs/(\\d+)$`));
    if (runMatch) {
      const run = state.runs.find((item) => String(item.id) === runMatch[1]);
      if (!run) return notFound();
      advanceRun(run);
      return ghOk(stripRun(run));
    }
    const jobsMatch = pathname.match(new RegExp(`^${repoPath}/actions/runs/(\\d+)/jobs$`));
    if (jobsMatch) {
      const run = state.runs.find((item) => String(item.id) === jobsMatch[1]);
      if (!run) return notFound();
      const behavior = state.runBehavior;
      const jobs = [
        { name: 'build', conclusion: behavior.buildConclusion || 'success', status: 'completed' },
      ];
      if (behavior.deployJob !== false) {
        const deployJob = {
          name: 'deploy',
          conclusion: behavior.deployConclusion || 'success',
          status: 'completed',
        };
        if (behavior.deployUrl) deployJob.outputs = { page_url: behavior.deployUrl };
        jobs.push(deployJob);
      }
      return ghOk({ total_count: jobs.length, jobs });
    }
    const compareMatch = pathname.match(new RegExp(`^${repoPath}/compare/(.+)$`));
    if (compareMatch) {
      if (state.compareError) return state.compareError;
      const [base, head] = compareMatch[1].split('...');
      if (typeof state.compare === 'function') return ghOk(state.compare(base, head));
      if (state.compare) return ghOk(state.compare);
      if (base === head) return ghOk({ status: 'identical', ahead_by: 0, commits: [] });
      return ghOk({ status: 'diverged', ahead_by: 0, behind_by: 1, commits: [] });
    }
    return notFound();
  }

  function runGh(args) {
    const list = args.map((item) => String(item));
    state.calls.push(list.join(' '));
    const key = list.join(' ');

    if (list[0] === 'workflow' && list[1] === 'run') {
      const method = 'WORKFLOW_RUN';
      const failure = consumeFailure(key, method);
      if (failure) return failure;
      let ref = 'main';
      let trackingId = null;
      for (let index = 2; index < list.length; index += 1) {
        if (list[index] === '--ref') ref = list[index + 1];
        if (list[index] === '-f' && String(list[index + 1]).startsWith('tracking_id=')) {
          trackingId = String(list[index + 1]).slice('tracking_id='.length);
        }
      }
      createRun(ref, trackingId);
      return ghOk('');
    }

    if (list[0] !== 'api') return ghError('unsupported gh command');
    let method = 'GET';
    let pathArg = null;
    const fields = {};
    for (let index = 1; index < list.length; index += 1) {
      const token = list[index];
      if (token === '--method' || token === '-X') {
        method = String(list[index + 1]).toUpperCase();
        index += 1;
        continue;
      }
      if (token === '-f' || token === '-F' || token === '--raw-field' || token === '--field') {
        const pair = String(list[index + 1]);
        const equals = pair.indexOf('=');
        fields[pair.slice(0, equals)] = pair.slice(equals + 1);
        index += 1;
        continue;
      }
      if (token.startsWith('-')) continue;
      if (!pathArg) pathArg = token;
    }
    const failure = consumeFailure(key, method);
    if (failure) return failure;
    if (!pathArg) return ghError('missing api path');
    const queryIndex = pathArg.indexOf('?');
    const query = new URLSearchParams(queryIndex === -1 ? '' : pathArg.slice(queryIndex + 1));
    return handleApi(pathArg, method, fields, query);
  }

  function fetchImpl(url) {
    const parsed = new URL(String(url));
    const base = new URL(baseUrl);
    if (!parsed.pathname.startsWith(base.pathname)) {
      return Promise.resolve(new Response('not found', { status: 404 }));
    }
    const relative = parsed.pathname.slice(base.pathname.length) || 'index.html';
    const body = state.siteFiles[relative];
    if (body === undefined) {
      return Promise.resolve(new Response('not found', { status: 404 }));
    }
    const contentType = relative.endsWith('.json')
      ? 'application/json; charset=utf-8'
      : relative.endsWith('.html')
        ? 'text/html; charset=utf-8'
        : relative.endsWith('.css')
          ? 'text/css'
          : 'application/octet-stream';
    return Promise.resolve(
      new Response(body, { status: 200, headers: { 'content-type': contentType } })
    );
  }

  const browserCheck =
    initial.browserCheck ||
    (async () => ({
      status: 'ok',
      detail: '模拟浏览器验收通过',
    }));

  return { state, runGh, fetchImpl, browserCheck, site, baseUrl, repoFull };
}

module.exports = {
  createGithubPagesMock,
  makeSiteFiles,
  WORKFLOW_CONTENT,
  PACKAGE_CONTENT,
};
