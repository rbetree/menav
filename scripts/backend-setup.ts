import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { createLogger, isVerbose, startTimer, type Logger } from '../src/lib/logging/logger.ts';
import { ensureSupportedNodeVersion } from './lib/node-version.ts';

const log = createLogger('backend:setup');

/**
 * backend:setup 安装向导：用 Cloudflare API 自动创建形态二所需资源，
 * 把手工抄写降到最低。凭证边界（硬约束）：
 * - API Token 只从环境变量 CLOUDFLARE_API_TOKEN 读取，或交互输入（不回显）；
 * - Token 与生成的 BUILD_TOKEN 不写入仓库文件、不打印到日志、不回传任何服务；
 * - BUILD_TOKEN 只经 API 写入 Worker secret 与 Pages 环境变量（双写同值）；
 * - wrangler.jsonc 只回填非密配置（database_id、TEAM_DOMAIN、POLICY_AUD、
 *   CF_ACCOUNT_ID、CF_PAGES_PROJECT），该文件本身不入库。
 * 真实账号执行由用户在本机运行；--dry-run 只打印计划，不发请求。
 */

export type SetupOptions = {
  accountId?: string;
  teamDomain?: string;
  adminEmail?: string;
  workerName: string;
  dbName: string;
  pagesProject: string;
  githubRepo?: string;
  workerSubdomain?: string;
  dryRun: boolean;
};

export type SetupDeps = {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  promptToken?: (question: string) => Promise<string>;
  randomBytes?: (size: number) => Buffer;
  logger?: Logger;
};

export function parseSetupArgs(argv: string[]): {
  options: SetupOptions;
  unknown: string[];
  help: boolean;
} {
  const options: SetupOptions = {
    workerName: 'menav-backend',
    dbName: 'menav-db',
    pagesProject: 'menav',
    dryRun: false,
  };
  const unknown: string[] = [];
  let help = false;
  const valueFlags: Record<string, keyof SetupOptions> = {
    '--account-id': 'accountId',
    '--team-domain': 'teamDomain',
    '--admin-email': 'adminEmail',
    '--worker-name': 'workerName',
    '--db-name': 'dbName',
    '--pages-project': 'pagesProject',
    '--github-repo': 'githubRepo',
    '--worker-subdomain': 'workerSubdomain',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (valueFlags[arg]) {
      const value = argv[index + 1];
      if (value && !value.startsWith('--')) {
        (options as Record<string, unknown>)[valueFlags[arg]] = value.trim();
        index += 1;
      } else unknown.push(arg);
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const separator = arg.indexOf('=');
      const flag = arg.slice(0, separator);
      const value = arg.slice(separator + 1).trim();
      if (valueFlags[flag] && value) (options as Record<string, unknown>)[valueFlags[flag]] = value;
      else unknown.push(arg);
    } else unknown.push(arg);
  }
  return { options, unknown, help };
}

type CfResult<T> = { success: boolean; result: T; errors?: { message?: string }[] };

async function cf<T>(
  fetchImpl: typeof fetch,
  token: string,
  method: string,
  apiPath: string,
  body?: unknown
): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl('https://api.cloudflare.com/client/v4' + apiPath, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error(`Cloudflare API ${method} ${apiPath} 无法连接`);
  }
  let data: CfResult<T>;
  try {
    data = (await response.json()) as CfResult<T>;
  } catch {
    throw new Error(`Cloudflare API ${method} ${apiPath} 返回无效响应（HTTP ${response.status}）`);
  }
  if (!response.ok || !data?.success) {
    const message =
      data?.errors
        ?.map((error) => error.message)
        .filter(Boolean)
        .join('; ') ||
      response.statusText ||
      `HTTP ${response.status}`;
    throw new Error(`Cloudflare API ${method} ${apiPath} 失败：${message}`);
  }
  return data.result;
}

/** 终端下关闭回显读取 Token；非 TTY 输入按行读取。 */
function promptHidden(question: string): Promise<string> {
  const input = process.stdin;
  const output = process.stderr;
  output.write(question);
  return new Promise((resolve, reject) => {
    let value = '';
    let settled = false;
    const raw = Boolean(input.isTTY && typeof input.setRawMode === 'function');
    const cleanup = () => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      if (raw) {
        input.setRawMode(false);
        input.pause();
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      output.write('\n');
      resolve(value.trim());
    };
    const onEnd = () => finish();
    const onData = (chunk: string | Buffer) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const char of text) {
        if (char === '\r' || char === '\n') {
          finish();
          return;
        }
        if (char === '\u0003') {
          settled = true;
          cleanup();
          output.write('\n');
          reject(new Error('已取消输入'));
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };
    if (raw) input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    input.on('data', onData);
    input.on('end', onEnd);
  });
}

function replaceStringField(text: string, field: string, value: string): string {
  const pattern = new RegExp(`("${field}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`);
  if (!pattern.test(text)) return text;
  return text.replace(pattern, (_match, prefix: string) => `${prefix}${JSON.stringify(value)}`);
}

function fillWrangler(repoRoot: string, values: Record<string, string>, logger: Logger): void {
  const target = path.join(repoRoot, 'workers', 'wrangler.jsonc');
  if (!fs.existsSync(target)) {
    logger.warn('workers/wrangler.jsonc 不存在，先运行 npm run backend:init');
    return;
  }
  let text = fs.readFileSync(target, 'utf8');
  let changed = false;
  const placeholders: Record<string, string> = {
    databaseId: 'REPLACE_WITH_D1_DATABASE_ID',
    teamDomain: 'https://REPLACE_WITH_TEAM.cloudflareaccess.com',
    policyAud: 'REPLACE_WITH_ACCESS_AUD',
    accountId: 'REPLACE_WITH_ACCOUNT_ID',
    pagesProject: 'REPLACE_WITH_PAGES_PROJECT',
  };
  for (const [key, placeholder] of Object.entries(placeholders)) {
    if (values[key] && text.includes(placeholder)) {
      text = text.replace(placeholder, () => values[key]);
      changed = true;
    }
  }
  // 自定义 --worker-name/--db-name 时同步配置目标，避免部署继续指向示例中的默认名称。
  for (const [key, field] of [
    ['workerName', 'name'],
    ['dbName', 'database_name'],
  ] as const) {
    if (!values[key]) continue;
    const next = replaceStringField(text, field, values[key]);
    if (next !== text) {
      text = next;
      changed = true;
    }
  }
  if (changed) {
    fs.writeFileSync(target, text, 'utf8');
    logger.ok('已回填 workers/wrangler.jsonc 的非密配置');
  } else {
    logger.info('workers/wrangler.jsonc 没有待回填的配置');
  }
}

type AccessApp = {
  id: string;
  aud?: string;
  name?: string;
  domain?: string;
  type?: string;
};

type AccessPolicy = {
  id: string;
  name?: string;
  decision?: string;
  precedence?: number;
};

export async function runSetup(
  options: SetupOptions,
  repoRoot: string,
  deps: SetupDeps = {}
): Promise<number> {
  const logger = deps.logger ?? log;
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const randomBytes = deps.randomBytes ?? ((size: number) => crypto.randomBytes(size));
  const plan = [
    `创建或复用 D1 数据库 ${options.dbName}`,
    `创建或复用 Pages 项目 ${options.pagesProject}（构建命令 npm run build:snapshot，输出 dist）`,
    '读取 workers.dev 子域并创建或复用 Access Self-hosted 应用（含身份与 Service Auth 策略）',
    '生成 BUILD_TOKEN 并双写 Worker secret 与 Pages 环境变量（Service Token 按需轮换）',
    '回填 workers/wrangler.jsonc 非密配置',
  ];
  if (options.dryRun) {
    logger.info('dry-run 计划（不发请求、不读凭证）：');
    plan.forEach((step, index) => console.log(`  ${index + 1}. ${step}`));
    return 0;
  }
  if (!options.accountId || !options.teamDomain || !options.adminEmail) {
    logger.error('缺少必填参数：--account-id、--team-domain、--admin-email');
    printUsage();
    return 1;
  }
  const teamDomain = options.teamDomain.replace(/\/$/, '');
  if (!/^https:\/\/[^\s/]+$/i.test(teamDomain)) {
    logger.error('--team-domain 必须是 https://<team>.cloudflareaccess.com 形式');
    return 1;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(options.adminEmail)) {
    logger.error('--admin-email 不是有效邮箱');
    return 1;
  }
  if (options.githubRepo && !/^[^/\s]+\/[^/\s]+$/.test(options.githubRepo)) {
    logger.error('--github-repo 必须是 owner/repo 形式');
    return 1;
  }
  const token =
    (env.CLOUDFLARE_API_TOKEN ?? '').trim() ||
    (await (deps.promptToken ?? promptHidden)('Cloudflare API Token（输入不回显）: ')).trim();
  if (!token) {
    logger.error('未提供 API Token');
    return 1;
  }
  const account = options.accountId.trim();

  // 1. D1：已存在则复用。
  const databases = await cf<{ uuid: string; name: string }[]>(
    fetchImpl,
    token,
    'GET',
    `/accounts/${account}/d1/database`
  );
  let database = (Array.isArray(databases) ? databases : []).find(
    (item) => item.name === options.dbName
  );
  if (!database) {
    database = await cf<{ uuid: string; name: string }>(
      fetchImpl,
      token,
      'POST',
      `/accounts/${account}/d1/database`,
      { name: options.dbName }
    );
    logger.ok(`已创建 D1 ${options.dbName}`);
  } else logger.ok(`复用已有 D1 ${options.dbName}`);

  // 2. Pages 项目：Git 源码需用户先在 Dashboard 授权 GitHub App；
  //    未提供 --github-repo 时创建 Direct Upload 项目并提示后续接 Git。
  let pagesExists = true;
  try {
    await cf(
      fetchImpl,
      token,
      'GET',
      `/accounts/${account}/pages/projects/${encodeURIComponent(options.pagesProject)}`
    );
  } catch {
    pagesExists = false;
  }
  if (!pagesExists) {
    await cf(fetchImpl, token, 'POST', `/accounts/${account}/pages/projects`, {
      name: options.pagesProject,
      production_branch: 'main',
      build_config: { build_command: 'npm run build:snapshot', destination_dir: 'dist' },
      ...(options.githubRepo
        ? {
            source: {
              type: 'github',
              config: {
                owner: options.githubRepo.split('/')[0],
                repo_name: options.githubRepo.split('/')[1],
                production_branch: 'main',
                deployments_enabled: false,
                production_deployments_enabled: false,
                preview_deployment_setting: 'none',
                pr_comments_enabled: false,
              },
            },
          }
        : {}),
    });
    logger.ok(`已创建 Pages 项目 ${options.pagesProject}`);
  } else logger.ok(`复用已有 Pages 项目 ${options.pagesProject}`);

  // 3. workers.dev 子域与 Access 应用：Access 应用域名必须指向真实的 Worker 主机名。
  let workerSubdomain = (options.workerSubdomain ?? '').trim();
  if (!workerSubdomain) {
    const info = await cf<{ subdomain?: string }>(
      fetchImpl,
      token,
      'GET',
      `/accounts/${account}/workers/subdomain`
    );
    workerSubdomain = typeof info?.subdomain === 'string' ? info.subdomain.trim() : '';
  }
  if (!workerSubdomain || !/^[a-z0-9-]+$/i.test(workerSubdomain)) {
    logger.error('无法读取 workers.dev 子域，请通过 --worker-subdomain 指定');
    return 1;
  }
  const workerHost = `${options.workerName}.${workerSubdomain}.workers.dev`;
  const appsResult = await cf<AccessApp[]>(
    fetchImpl,
    token,
    'GET',
    `/accounts/${account}/access/apps`
  );
  const appList = Array.isArray(appsResult) ? appsResult : [];
  const matchedApp =
    appList.find((item) => item.domain === workerHost) ??
    appList.find((item) => item.name === 'MeNav Backend' && item.type === 'self_hosted');
  let app: AccessApp;
  if (matchedApp) {
    if (matchedApp.domain === workerHost) {
      app = matchedApp;
      logger.ok('复用已有 Access 应用');
    } else {
      const updated = await cf<AccessApp>(
        fetchImpl,
        token,
        'PUT',
        `/accounts/${account}/access/apps/${encodeURIComponent(matchedApp.id)}`,
        {
          name: 'MeNav Backend',
          type: 'self_hosted',
          domain: workerHost,
          session_duration: '24h',
        }
      );
      app = { ...matchedApp, ...updated, id: matchedApp.id, aud: updated?.aud ?? matchedApp.aud };
      logger.ok('已更新 Access 应用域名');
    }
  } else {
    app = await cf<AccessApp>(fetchImpl, token, 'POST', `/accounts/${account}/access/apps`, {
      name: 'MeNav Backend',
      type: 'self_hosted',
      domain: workerHost,
      session_duration: '24h',
    });
    logger.ok('已创建 Access 应用');
  }
  if (!app.aud) throw new Error('Access 应用响应缺少 aud，无法回填 POLICY_AUD');

  const accessBase = `/accounts/${account}/access/apps/${encodeURIComponent(app.id)}`;
  const policiesResult = await cf<AccessPolicy[]>(
    fetchImpl,
    token,
    'GET',
    `${accessBase}/policies`
  );
  const policyList = Array.isArray(policiesResult) ? policiesResult : [];
  const ensurePolicy = async (
    name: string,
    decision: string,
    include: Record<string, unknown>[]
  ): Promise<void> => {
    const existing = policyList.find((item) => item.name === name);
    const body = {
      name,
      decision,
      include,
      ...(typeof existing?.precedence === 'number' ? { precedence: existing.precedence } : {}),
    };
    if (existing) {
      await cf(
        fetchImpl,
        token,
        'PUT',
        `${accessBase}/policies/${encodeURIComponent(existing.id)}`,
        body
      );
    } else {
      await cf(fetchImpl, token, 'POST', `${accessBase}/policies`, body);
    }
  };
  await ensurePolicy('Admin identity', 'allow', [{ email: { email: options.adminEmail } }]);
  await ensurePolicy('Build service auth', 'non_identity', [{ any_valid_service_token: {} }]);
  logger.ok('已配置 Access 身份与 Service Auth 策略');

  // 4. 先回填 wrangler.jsonc，Worker 尚未部署时也能用生成的配置继续部署。
  fillWrangler(
    repoRoot,
    {
      databaseId: database.uuid,
      teamDomain,
      policyAud: app.aud,
      accountId: account,
      pagesProject: options.pagesProject,
      workerName: options.workerName,
      dbName: options.dbName,
    },
    logger
  );

  // 5. BUILD_TOKEN 双写：Worker secret + Pages 环境变量（同值，不落盘不打印）。
  const buildToken = randomBytes(32).toString('hex');
  try {
    await cf(
      fetchImpl,
      token,
      'PUT',
      `/accounts/${account}/workers/scripts/${encodeURIComponent(options.workerName)}/secrets`,
      { name: 'BUILD_TOKEN', text: buildToken, type: 'secret_text' }
    );
  } catch (error) {
    logger.warn(`写入 Worker secret BUILD_TOKEN 失败：${errorText(error)}`);
    logger.warn(
      '若 Worker 尚未部署或 Token 缺少 Workers Scripts 写权限，请先运行 npm run backend:doctor 与 npm run backend:deploy，再重新运行 npm run backend:setup'
    );
    return 1;
  }

  // 6. Service Token 轮换后写入 Pages 环境变量；新 Token 写入失败时清理旧 Token。
  let oldTokens: { id: string }[] = [];
  try {
    const tokensResult = await cf<{ id: string; name?: string }[]>(
      fetchImpl,
      token,
      'GET',
      `/accounts/${account}/access/service_tokens`
    );
    oldTokens = (Array.isArray(tokensResult) ? tokensResult : []).filter(
      (item) => item.name === 'menav-pages-build' && typeof item.id === 'string'
    );
  } catch (error) {
    logger.warn(`读取已有 Service Token 失败，将直接创建新 Token：${errorText(error)}`);
  }
  const serviceToken = await cf<{ id?: string; client_id: string; client_secret: string }>(
    fetchImpl,
    token,
    'POST',
    `/accounts/${account}/access/service_tokens`,
    { name: 'menav-pages-build' }
  );
  try {
    await cf(
      fetchImpl,
      token,
      'PATCH',
      `/accounts/${account}/pages/projects/${encodeURIComponent(options.pagesProject)}`,
      {
        deployment_configs: {
          production: {
            env_vars: {
              MENAV_BACKEND_URL: { type: 'plain_text', value: `https://${workerHost}` },
              MENAV_BUILD_TOKEN: { type: 'secret_text', value: buildToken },
              CF_ACCESS_CLIENT_ID: { type: 'plain_text', value: serviceToken.client_id },
              CF_ACCESS_CLIENT_SECRET: {
                type: 'secret_text',
                value: serviceToken.client_secret,
              },
              NODE_VERSION: { type: 'plain_text', value: '24' },
            },
          },
        },
      }
    );
  } catch (error) {
    if (serviceToken.id) {
      await cf(
        fetchImpl,
        token,
        'DELETE',
        `/accounts/${account}/access/service_tokens/${encodeURIComponent(serviceToken.id)}`
      ).catch(() => undefined);
    }
    throw error;
  }
  for (const old of oldTokens) {
    if (old.id === serviceToken.id) continue;
    try {
      await cf(
        fetchImpl,
        token,
        'DELETE',
        `/accounts/${account}/access/service_tokens/${encodeURIComponent(old.id)}`
      );
    } catch {
      logger.warn('旧 Service Token 清理失败，请稍后在 Cloudflare 控制台删除');
    }
  }
  logger.ok('已双写 BUILD_TOKEN 与 Pages 环境变量');
  logger.info('下一步：npm run backend:doctor 检查，然后 npm run backend:deploy 部署 Worker');
  return 0;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function printUsage(): void {
  console.log(
    '用法：npm run backend:setup -- --account-id <id> --team-domain <https://team.cloudflareaccess.com> --admin-email <邮箱> [--worker-subdomain <subdomain>] [--github-repo <owner/repo>] [--dry-run]'
  );
  console.log('  Token 从环境变量 CLOUDFLARE_API_TOKEN 读取或交互隐藏输入，不写入仓库与日志');
  console.log('  --worker-subdomain  手动指定 workers.dev 子域（默认通过 API 读取）');
  console.log('  --dry-run  只打印计划，不发请求');
}

async function main() {
  const elapsedMs = startTimer();
  const repoRoot = path.resolve(__dirname, '..');
  if (!ensureSupportedNodeVersion({ repoRoot, log, command: 'npm run backend:setup' })) {
    process.exitCode = 1;
    return;
  }
  const { options, unknown, help } = parseSetupArgs(process.argv.slice(2));
  if (help) {
    printUsage();
    return;
  }
  if (unknown.length > 0) {
    log.error(`未知参数：${unknown.join(' ')}`);
    printUsage();
    process.exitCode = 1;
    return;
  }
  const exitCode = await runSetup(options, repoRoot);
  if (exitCode !== 0) {
    process.exitCode = exitCode;
    return;
  }
  log.ok('完成', { ms: elapsedMs() });
}

if (require.main === module) {
  main().catch((error) => {
    log.error('安装向导失败', { message: errorText(error) });
    if (isVerbose() && error instanceof Error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  });
}

module.exports = { main, runSetup, parseSetupArgs };
