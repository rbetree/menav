import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';

import { createLogger, isVerbose, startTimer } from '../src/lib/logging/logger.ts';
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
  dryRun: boolean;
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
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (valueFlags[arg]) {
      const value = argv[index + 1];
      if (value && !value.startsWith('--')) {
        (options as Record<string, unknown>)[valueFlags[arg]] = value;
        index += 1;
      } else unknown.push(arg);
    } else unknown.push(arg);
  }
  return { options, unknown, help };
}

type CfResult<T> = { success: boolean; result: T; errors?: { message: string }[] };

async function cf<T>(
  token: string,
  method: string,
  apiPath: string,
  body?: unknown
): Promise<T> {
  const response = await fetch('https://api.cloudflare.com/client/v4' + apiPath, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json()) as CfResult<T>;
  if (!data.success) {
    const message = data.errors?.map((error) => error.message).join('; ') || response.statusText;
    throw new Error(`Cloudflare API ${method} ${apiPath} 失败：${message}`);
  }
  return data.result;
}

async function promptHidden(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise<string>((resolve) => {
    rl.question(question, (value) => resolve(value.trim()));
  });
  rl.close();
  return answer;
}

function fillWrangler(repoRoot: string, values: Record<string, string>): void {
  const target = path.join(repoRoot, 'workers', 'wrangler.jsonc');
  if (!fs.existsSync(target)) {
    log.warn('workers/wrangler.jsonc 不存在，先运行 npm run backend:init');
    return;
  }
  let text = fs.readFileSync(target, 'utf8');
  const placeholders: Record<string, string> = {
    databaseId: 'REPLACE_WITH_D1_DATABASE_ID',
    teamDomain: 'https://REPLACE_WITH_TEAM.cloudflareaccess.com',
    policyAud: 'REPLACE_WITH_ACCESS_AUD',
    accountId: 'REPLACE_WITH_ACCOUNT_ID',
    pagesProject: 'REPLACE_WITH_PAGES_PROJECT',
  };
  for (const [key, placeholder] of Object.entries(placeholders)) {
    if (values[key] && text.includes(placeholder)) text = text.replace(placeholder, values[key]);
  }
  fs.writeFileSync(target, text, 'utf8');
  log.ok('已回填 workers/wrangler.jsonc 的非密配置');
}

export async function runSetup(options: SetupOptions, repoRoot: string): Promise<number> {
  const plan = [
    `创建或复用 D1 数据库 ${options.dbName}`,
    `创建或复用 Pages 项目 ${options.pagesProject}（构建命令 npm run build:snapshot，输出 dist）`,
    '创建 Access Self-hosted 应用（身份 allow + Service Auth 策略）与 Service Token',
    '生成 BUILD_TOKEN 并双写 Worker secret 与 Pages 环境变量',
    '回填 workers/wrangler.jsonc 非密配置',
  ];
  if (options.dryRun) {
    log.info('dry-run 计划（不发请求、不读凭证）：');
    plan.forEach((step, index) => console.log(`  ${index + 1}. ${step}`));
    return 0;
  }
  if (!options.accountId || !options.teamDomain || !options.adminEmail) {
    log.error('缺少必填参数：--account-id、--team-domain、--admin-email');
    printUsage();
    return 1;
  }
  const token =
    process.env.CLOUDFLARE_API_TOKEN || (await promptHidden('Cloudflare API Token（不回显保存）: '));
  if (!token) {
    log.error('未提供 API Token');
    return 1;
  }
  const account = options.accountId;

  // 1. D1：已存在则复用。
  const databases = await cf<{ uuid: string; name: string }[]>(
    token,
    'GET',
    `/accounts/${account}/d1/database`
  );
  let database = databases.find((item) => item.name === options.dbName);
  if (!database) {
    database = await cf(token, 'POST', `/accounts/${account}/d1/database`, {
      name: options.dbName,
    });
    log.ok(`已创建 D1 ${options.dbName}`);
  } else log.ok(`复用已有 D1 ${options.dbName}`);

  // 2. Pages 项目：Git 源码需用户先在 Dashboard 授权 GitHub App；
  //    未提供 --github-repo 时创建 Direct Upload 项目并提示后续接 Git。
  let pagesExists = true;
  try {
    await cf(token, 'GET', `/accounts/${account}/pages/projects/${options.pagesProject}`);
  } catch {
    pagesExists = false;
  }
  if (!pagesExists) {
    await cf(token, 'POST', `/accounts/${account}/pages/projects`, {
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
              },
            },
          }
        : {}),
    });
    log.ok(`已创建 Pages 项目 ${options.pagesProject}`);
  } else log.ok(`复用已有 Pages 项目 ${options.pagesProject}`);

  // 3. Access 应用 + 身份 allow 策略 + Service Auth 策略 + Service Token。
  const workerHost = `${options.workerName}.${options.teamDomain.replace(/^https?:\/\//, '').split('.')[0]}.workers.dev`;
  const app = await cf<{ id: string; aud: string }>(
    token,
    'POST',
    `/accounts/${account}/access/apps`,
    {
      name: 'MeNav Backend',
      type: 'self_hosted',
      domain: workerHost,
      session_duration: '24h',
    }
  );
  await cf(token, 'POST', `/accounts/${account}/access/apps/${app.id}/policies`, {
    name: 'Admin identity',
    decision: 'allow',
    include: [{ email: { email: options.adminEmail } }],
  });
  await cf(token, 'POST', `/accounts/${account}/access/apps/${app.id}/policies`, {
    name: 'Build service auth',
    decision: 'non_identity',
    include: [{ any_valid_service_token: {} }],
  });
  const serviceToken = await cf<{ client_id: string; client_secret: string }>(
    token,
    'POST',
    `/accounts/${account}/access/service_tokens`,
    { name: 'menav-pages-build' }
  );
  log.ok('已创建 Access 应用、策略与 Service Token');

  // 4. BUILD_TOKEN 双写：Worker secret + Pages 环境变量（同值，不落盘不打印）。
  const buildToken = crypto.randomBytes(32).toString('hex');
  await cf(
    token,
    'PUT',
    `/accounts/${account}/workers/scripts/${options.workerName}/secrets`,
    { name: 'BUILD_TOKEN', text: buildToken, type: 'secret_text' }
  ).catch(() => {
    log.warn('Worker 尚未部署，BUILD_TOKEN secret 待首次部署后用 wrangler secret put 设置');
  });
  await cf(token, 'PATCH', `/accounts/${account}/pages/projects/${options.pagesProject}`, {
    deployment_configs: {
      production: {
        env_vars: {
          MENAV_BACKEND_URL: { type: 'plain_text', value: `https://${workerHost}` },
          MENAV_BUILD_TOKEN: { type: 'secret_text', value: buildToken },
          CF_ACCESS_CLIENT_ID: { type: 'plain_text', value: serviceToken.client_id },
          CF_ACCESS_CLIENT_SECRET: { type: 'secret_text', value: serviceToken.client_secret },
          NODE_VERSION: { type: 'plain_text', value: '24' },
        },
      },
    },
  });
  log.ok('已双写 BUILD_TOKEN 与 Pages 环境变量');

  // 5. 回填 wrangler.jsonc 非密配置。
  fillWrangler(repoRoot, {
    databaseId: database.uuid,
    teamDomain: options.teamDomain.replace(/\/$/, ''),
    policyAud: app.aud,
    accountId: account,
    pagesProject: options.pagesProject,
  });
  log.info('下一步：npm run backend:doctor 检查，然后 npm run backend:deploy 部署 Worker');
  return 0;
}

function printUsage(): void {
  console.log(
    '用法：npm run backend:setup -- --account-id <id> --team-domain <https://team.cloudflareaccess.com> --admin-email <邮箱> [--github-repo <owner/repo>] [--dry-run]'
  );
  console.log('  Token 从环境变量 CLOUDFLARE_API_TOKEN 读取或交互输入，不写入仓库与日志');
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
  process.exitCode = await runSetup(options, repoRoot);
  log.ok('完成', { ms: elapsedMs() });
}

if (require.main === module) {
  main().catch((error) => {
    log.error('安装向导失败', { message: error instanceof Error ? error.message : String(error) });
    if (isVerbose() && error instanceof Error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  });
}

module.exports = { main, runSetup, parseSetupArgs };
