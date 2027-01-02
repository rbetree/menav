'use strict';

const OPTION_PREFIX = '--';

function parseOptions(argv, definitions) {
  const values = {};
  const positionals = [];
  const args = Array.isArray(argv) ? argv.slice() : [];

  for (let index = 0; index < args.length; index += 1) {
    const token = String(args[index]);
    if (token === '-h') {
      values.help = true;
      continue;
    }
    if (!token.startsWith(OPTION_PREFIX)) {
      positionals.push(token);
      continue;
    }

    const equalsIndex = token.indexOf('=');
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    const definition = definitions[name];
    if (!definition) return { error: `未知参数: ${name}` };

    if (definition.type === 'boolean') {
      if (equalsIndex !== -1) return { error: `参数 ${name} 不接受取值` };
      values[definition.key] = true;
      continue;
    }

    if (equalsIndex !== -1) {
      values[definition.key] = token.slice(equalsIndex + 1);
      continue;
    }

    const next = args[index + 1];
    if (next === undefined || String(next).startsWith(OPTION_PREFIX)) {
      return { error: `参数 ${name} 缺少取值` };
    }
    values[definition.key] = String(next);
    index += 1;
  }

  if (positionals.length > 0) {
    return { error: `不支持位置参数: ${positionals.join(' ')}` };
  }

  return { values };
}

function parsePositiveInteger(raw, name) {
  if (!/^\d+$/.test(String(raw))) return { error: `${name} 必须是正整数` };
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return { error: `${name} 必须是正整数` };
  return { value };
}

const SETUP_OPTIONS = {
  '--target': { key: 'target', type: 'value' },
  '--plan': { key: 'plan', type: 'boolean' },
  '--apply': { key: 'apply', type: 'boolean' },
  '--json': { key: 'json', type: 'boolean' },
  '--build': { key: 'build', type: 'boolean' },
  '--preview': { key: 'preview', type: 'boolean' },
  '--port': { key: 'port', type: 'value' },
  '--repo': { key: 'repo', type: 'value' },
  '--branch': { key: 'branch', type: 'value' },
  '--timeout': { key: 'timeout', type: 'value' },
  '--wait-timeout': { key: 'waitTimeout', type: 'value' },
  '--poll-interval': { key: 'pollInterval', type: 'value' },
  '--enable-pages': { key: 'enablePages', type: 'boolean' },
  '--page': { key: 'page', type: 'value' },
  '--query': { key: 'query', type: 'value' },
  '--help': { key: 'help', type: 'boolean' },
};

const TARGETS = ['local', 'github-pages'];

function parseSetupArgs(argv) {
  const parsed = parseOptions(argv, SETUP_OPTIONS);
  if (parsed.error) return { ok: false, error: parsed.error };

  const values = parsed.values;
  if (values.help) return { ok: true, help: true };

  if (!values.target) {
    return { ok: false, error: `缺少 --target（可选：${TARGETS.join('、')}）` };
  }
  if (values.plan && values.apply) return { ok: false, error: '--plan 与 --apply 不能同时使用' };
  if (values.build && values.preview)
    return { ok: false, error: '--build 与 --preview 不能同时使用' };

  const target = values.target;
  const mode = values.plan
    ? 'plan'
    : values.apply
      ? 'apply'
      : target === 'local'
        ? 'apply'
        : 'plan';
  const action = values.build ? 'build' : 'preview';

  if (target !== 'local' && (values.build || values.preview)) {
    return { ok: false, error: '--build 与 --preview 仅适用于 local 目标' };
  }
  if (
    target === 'local' &&
    (values.waitTimeout !== undefined ||
      values.pollInterval !== undefined ||
      values.enablePages ||
      values.page !== undefined ||
      values.query !== undefined)
  ) {
    return {
      ok: false,
      error:
        '--wait-timeout、--poll-interval、--enable-pages、--page 与 --query 仅适用于 github-pages 目标',
    };
  }

  let port = null;
  if (values.port !== undefined) {
    const parsedPort = parsePositiveInteger(values.port, '--port');
    if (parsedPort.error) return { ok: false, error: parsedPort.error };
    if (parsedPort.value > 65535) return { ok: false, error: '--port 必须在 1-65535 之间' };
    port = parsedPort.value;
  }

  let timeoutMs = 15000;
  if (values.timeout !== undefined) {
    const parsedTimeout = parsePositiveInteger(values.timeout, '--timeout');
    if (parsedTimeout.error) return { ok: false, error: parsedTimeout.error };
    timeoutMs = parsedTimeout.value;
  }

  let waitTimeoutMs = 900000;
  if (values.waitTimeout !== undefined) {
    const parsedWait = parsePositiveInteger(values.waitTimeout, '--wait-timeout');
    if (parsedWait.error) return { ok: false, error: parsedWait.error };
    waitTimeoutMs = parsedWait.value;
  }

  let pollIntervalMs = 2000;
  if (values.pollInterval !== undefined) {
    const parsedPoll = parsePositiveInteger(values.pollInterval, '--poll-interval');
    if (parsedPoll.error) return { ok: false, error: parsedPoll.error };
    if (parsedPoll.value > 60000) return { ok: false, error: '--poll-interval 不能超过 60000' };
    pollIntervalMs = parsedPoll.value;
  }

  let repo = null;
  if (values.repo !== undefined) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(values.repo)) {
      return { ok: false, error: '--repo 格式应为 owner/name' };
    }
    repo = values.repo;
  }

  let branch = null;
  if (values.branch !== undefined) {
    if (!/^[A-Za-z0-9._/-]+$/.test(values.branch)) {
      return { ok: false, error: '--branch 只能包含字母、数字、点、下划线、连字符与斜杠' };
    }
    branch = values.branch;
  }

  let page = null;
  if (values.page !== undefined) {
    page = String(values.page).trim();
    if (!page) return { ok: false, error: '--page 不能为空' };
    if (!/^[A-Za-z0-9_-]+$/.test(page))
      return { ok: false, error: '--page 只能包含字母、数字、下划线与连字符' };
  }

  let query = null;
  if (values.query !== undefined) {
    query = String(values.query).trim();
    if (!query) return { ok: false, error: '--query 不能为空' };
  }

  return {
    ok: true,
    config: {
      target,
      mode,
      action,
      json: Boolean(values.json),
      port,
      repo,
      branch,
      page,
      query,
      timeoutMs,
      waitTimeoutMs,
      pollIntervalMs,
      enablePages: Boolean(values.enablePages),
    },
  };
}

function setupHelpText() {
  return [
    '用法:',
    '  npm run setup -- --target local [--plan | --apply] [--preview | --build] [--json] [--port <端口>]',
    '  npm run --silent setup -- --target github-pages --plan [--json] [--repo <owner/name>] [--branch <分支>]',
    '  npm run --silent setup -- --target github-pages --apply [--json] [--repo <owner/name>] [--branch <分支>]',
    '',
    '说明:',
    '  --target local         本地预览（默认）或一次性构建（--build）',
    '  --target github-pages  GitHub Pages 只读计划（默认）或执行（--apply）',
    '  --plan                 只读预检，不安装、不创建、不写配置',
    '  --apply                执行（local 默认；github-pages 会写入 Pages/Actions 配置、触发工作流并核验站点）',
    '  --json                 机器输出：stdout 仅一个 JSON 对象，日志走 stderr（npm 请加 --silent）',
    '  --port <端口>          本地预览端口',
    '  --repo owner/name      GitHub 目标仓库，默认读取 git origin 远端',
    '  --branch <分支>        GitHub Pages 目标分支，默认 main',
    '  --timeout <毫秒>       单次平台探测或站点请求超时，默认 15000',
    '  --wait-timeout <毫秒>  等待工作流运行的总上限，默认 900000',
    '  --poll-interval <毫秒> 轮询初始间隔，失败退避到最多 10000，默认 2000',
    '  --enable-pages         当 ENABLE_GITHUB_PAGES=false 时将其设为 true 再部署',
    '  --page <页面ID>        apply 核验的直达页面，默认 bookmarks',
    '  --query <搜索词>       apply 核验的搜索词，默认 zhihu',
    '',
    '退出码: 0 完成，2 参数或配置错误，3 等待身份或授权，4 目标冲突，5 执行失败，',
    '        6 验证失败，7 超时或中断待核实',
    '',
  ].join('\n');
}

const VERIFY_OPTIONS = {
  '--url': { key: 'url', type: 'value' },
  '--json': { key: 'json', type: 'boolean' },
  '--page': { key: 'page', type: 'value' },
  '--query': { key: 'query', type: 'value' },
  '--expect-version': { key: 'expectVersion', type: 'value' },
  '--expect-index-version': { key: 'expectIndexVersion', type: 'value' },
  '--expect-commit': { key: 'expectCommit', type: 'value' },
  '--no-browser': { key: 'noBrowser', type: 'boolean' },
  '--require-browser': { key: 'requireBrowser', type: 'boolean' },
  '--timeout': { key: 'timeout', type: 'value' },
  '--help': { key: 'help', type: 'boolean' },
};

function parseVerifyArgs(argv, defaults = {}) {
  const parsed = parseOptions(argv, VERIFY_OPTIONS);
  if (parsed.error) return { ok: false, error: parsed.error };

  const values = parsed.values;
  if (values.help) return { ok: true, help: true };
  if (!values.url) return { ok: false, error: '缺少 --url' };

  let url;
  try {
    url = new URL(values.url);
  } catch {
    return { ok: false, error: `--url 不是有效地址: ${values.url}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '--url 只支持 http 或 https' };
  }

  if (values.noBrowser && values.requireBrowser) {
    return { ok: false, error: '--no-browser 与 --require-browser 不能同时使用' };
  }

  const page = values.page === undefined ? 'bookmarks' : String(values.page).trim();
  if (!page) return { ok: false, error: '--page 不能为空' };
  if (!/^[A-Za-z0-9_-]+$/.test(page))
    return { ok: false, error: '--page 只能包含字母、数字、下划线与连字符' };

  const query = values.query === undefined ? 'zhihu' : String(values.query).trim();
  if (!query) return { ok: false, error: '--query 不能为空' };

  let expectVersion = defaults.expectVersion || null;
  if (values.expectVersion !== undefined) {
    expectVersion = String(values.expectVersion).trim();
    if (!expectVersion) return { ok: false, error: '--expect-version 不能为空' };
  }

  let expectIndexVersion = null;
  if (values.expectIndexVersion !== undefined) {
    expectIndexVersion = String(values.expectIndexVersion).trim();
    if (!expectIndexVersion) return { ok: false, error: '--expect-index-version 不能为空' };
  }

  let expectCommit = null;
  if (values.expectCommit !== undefined) {
    expectCommit = String(values.expectCommit).trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(expectCommit)) {
      return { ok: false, error: '--expect-commit 应为 7-40 位十六进制提交 SHA' };
    }
  }

  let timeoutMs = 15000;
  if (values.timeout !== undefined) {
    const parsedTimeout = parsePositiveInteger(values.timeout, '--timeout');
    if (parsedTimeout.error) return { ok: false, error: parsedTimeout.error };
    timeoutMs = parsedTimeout.value;
  }

  return {
    ok: true,
    config: {
      url: url.href,
      json: Boolean(values.json),
      page,
      query,
      expectVersion,
      expectIndexVersion,
      expectCommit,
      skipBrowser: Boolean(values.noBrowser),
      requireBrowser: Boolean(values.requireBrowser),
      timeoutMs,
    },
  };
}

function verifyHelpText() {
  return [
    '用法:',
    '  npm run --silent verify -- --url <站点地址> [--json] [--page <页面ID>] [--query <搜索词>]',
    '',
    '说明:',
    '  --url <地址>             站点地址，子路径请保留结尾斜杠（如 https://example.org/menav/）',
    '  --page <页面ID>          直达页面，默认 bookmarks',
    '  --query <搜索词>         搜索验收词，默认 zhihu',
    '  --expect-version <版本>  预期站点版本，默认读取本仓库 package.json 的 version',
    '  --expect-index-version <hash> 预期搜索索引版本',
    '  --expect-commit <sha>    预期构建提交（核对 menav-build.json 的 commit）',
    '  --no-browser             跳过浏览器验收，结果标为部分验收',
    '  --require-browser        要求浏览器验收，浏览器不可用时判为验证失败',
    '  --timeout <毫秒>         单个请求或浏览器步骤超时，默认 15000',
    '  --json                   机器输出：stdout 仅一个 JSON 对象（npm 请加 --silent）',
    '',
    '退出码: 0 完成（含部分验收），2 参数错误，6 验证失败，7 超时待核实',
    '',
  ].join('\n');
}

module.exports = {
  parseOptions,
  parseSetupArgs,
  setupHelpText,
  parseVerifyArgs,
  verifyHelpText,
};
