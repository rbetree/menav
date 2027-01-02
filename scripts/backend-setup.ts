import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { createLogger, isVerbose, startTimer, type Logger } from '../src/lib/logging/logger.ts';
import {
  getD1Binding,
  getEffectiveConfig,
  getVars,
  isLocalConfigName,
  isPlaceholderValue,
  isTestConfigName,
  readEnvFile,
  readJsonc,
} from './lib/backend-config.ts';
import { defaultD1Query } from './backend-verify.ts';
import { ensureSupportedNodeVersion } from './lib/node-version.ts';

const log = createLogger('backend:setup');

/**
 * backend:setup 安装向导：用 Cloudflare API 创建或复用形态二所需资源，
 * 把手工抄写降到最低。凭证边界（硬约束）：
 * - 安装身份只从环境变量 CLOUDFLARE_API_TOKEN 读取，或交互输入（不回显）；
 * - 运行时 CF_API_TOKEN 只从 MENAV_RUNTIME_CF_API_TOKEN 读取或交互输入，且必须与安装身份分离；
 * - 任何 Token 与生成的 BUILD_TOKEN 不写入仓库文件、不打印到日志、不回传任何服务；
 * - 本地归属记录 workers/.menav-setup-state.json 只保存资源 ID、账号与哈希，不含密文；
 * - BUILD_TOKEN 与运行时 CF_API_TOKEN 只经 API 写入 Worker secret，BUILD_TOKEN 另写入 Pages 环境变量；
 * - wrangler.jsonc 只回填非密配置（database_id、TEAM_DOMAIN、POLICY_AUD、
 *   CF_ACCOUNT_ID、CF_PAGES_PROJECT），该文件本身不入库。
 * 真实账号执行由用户在本机运行；--dry-run 只输出离线说明，不发请求。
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
  configName: string;
  dryRun: boolean;
  check: boolean;
  rotate: boolean;
};

export type SetupDeps = {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  promptToken?: (question: string) => Promise<string>;
  promptRuntimeToken?: (question: string) => Promise<string>;
  randomBytes?: (size: number) => Buffer;
  logger?: Logger;
  now?: () => Date;
  d1Query?: (sql: string) => Promise<Record<string, unknown>[]>;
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
    configName: 'wrangler.jsonc',
    dryRun: false,
    check: false,
    rotate: false,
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
    '--config': 'configName',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--check') options.check = true;
    else if (arg === '--rotate') options.rotate = true;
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

const API_BASE = 'https://api.cloudflare.com/client/v4';
const STATE_VERSION = 1;
const PAGES_BUILD_COMMAND = 'npm run build:snapshot';
const PAGES_DESTINATION = 'dist';
const PRODUCTION_BRANCH = 'main';
const CORE_D1_TABLES = ['settings', 'pages', 'categories', 'sites', 'content_state', 'publication'];

class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
  }
}

type CfErrorKind =
  | 'permission'
  | 'rate_limit'
  | 'not_found'
  | 'timeout'
  | 'network'
  | 'invalid'
  | 'http';

class CfApiError extends Error {
  readonly status: number;
  readonly kind: CfErrorKind;
  constructor(message: string, status: number, kind: CfErrorKind) {
    super(message);
    this.name = 'CfApiError';
    this.status = status;
    this.kind = kind;
  }
}

type ResultInfo = {
  page?: number;
  per_page?: number;
  count?: number;
  total_count?: number;
  total_pages?: number;
};

type CfEnvelope<T> = {
  success?: boolean;
  result?: T;
  errors?: { code?: number; message?: string }[];
  result_info?: ResultInfo;
};

async function cfRequest<T>(
  fetchImpl: typeof fetch,
  token: string,
  method: string,
  apiPath: string,
  body: unknown,
  resource: string
): Promise<CfEnvelope<T>> {
  let response: Response;
  try {
    response = await fetchImpl(API_BASE + apiPath, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    const timedOut = name === 'TimeoutError' || name === 'AbortError';
    throw new CfApiError(
      `Cloudflare API ${method} ${resource}${timedOut ? ' 请求超时' : ' 无法连接'}`,
      0,
      timedOut ? 'timeout' : 'network'
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CfApiError(
      `Cloudflare API ${method} ${resource} 返回无效响应（HTTP ${response.status}）`,
      response.status,
      'invalid'
    );
  }
  const data = payload && typeof payload === 'object' ? (payload as CfEnvelope<T>) : undefined;
  if (!response.ok || data?.success !== true) {
    const message =
      data?.errors
        ?.map((error) => error.message)
        .filter(Boolean)
        .join('; ') ||
      response.statusText ||
      `HTTP ${response.status}`;
    let kind: CfErrorKind = 'http';
    if (response.status === 401 || response.status === 403) kind = 'permission';
    else if (response.status === 429) kind = 'rate_limit';
    else if (response.status === 404) kind = 'not_found';
    throw new CfApiError(
      `Cloudflare API ${method} ${resource} 失败：${message}`,
      response.status,
      kind
    );
  }
  return data ?? {};
}

async function cf<T>(
  fetchImpl: typeof fetch,
  token: string,
  method: string,
  apiPath: string,
  body: unknown,
  resource: string
): Promise<T> {
  const data = await cfRequest<T>(fetchImpl, token, method, apiPath, body, resource);
  return data.result as T;
}

/** 翻完所有分页后再判断资源是否存在，避免第二页命中时误建重复资源。 */
async function cfList<T>(
  fetchImpl: typeof fetch,
  token: string,
  apiPath: string,
  resource: string
): Promise<T[]> {
  const perPage = 50;
  const items: T[] = [];
  let page = 1;
  for (let guard = 0; guard < 1000; guard += 1) {
    const separator = apiPath.includes('?') ? '&' : '?';
    const data = await cfRequest<T[]>(
      fetchImpl,
      token,
      'GET',
      `${apiPath}${separator}page=${page}&per_page=${perPage}`,
      undefined,
      resource
    );
    const result = data.result;
    if (!Array.isArray(result)) {
      throw new CfApiError(`${resource} 响应格式无效`, 200, 'invalid');
    }
    items.push(...result);
    const info = data.result_info;
    if (info && typeof info.total_pages === 'number' && Number.isFinite(info.total_pages)) {
      if (page >= info.total_pages) break;
      page += 1;
      continue;
    }
    if (info && typeof info.total_count === 'number' && Number.isFinite(info.total_count)) {
      if (items.length >= info.total_count || result.length === 0) break;
      page += 1;
      continue;
    }
    break;
  }
  return items;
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

function replaceStringField(text: string, field: string, value: string, fromIndex = 0): string {
  const pattern = new RegExp(`("${field}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'g');
  pattern.lastIndex = fromIndex;
  const match = pattern.exec(text);
  if (!match || match.index === undefined) return text;
  return `${text.slice(0, match.index)}${match[1]}${JSON.stringify(value)}${text.slice(match.index + match[0].length)}`;
}

function fillWrangler(
  repoRoot: string,
  configName: string,
  values: Record<string, string>,
  logger: Logger
): void {
  const target = path.join(repoRoot, 'workers', configName);
  if (!fs.existsSync(target)) {
    logger.warn(`workers/${configName} 不存在，先运行 npm run backend:init`);
    return;
  }
  let text = fs.readFileSync(target, 'utf8');
  let changed = false;
  const placeholders: Record<string, string[]> = {
    databaseId: ['REPLACE_WITH_D1_DATABASE_ID', 'REPLACE_WITH_STAGING_D1_DATABASE_ID'],
    teamDomain: ['REPLACE_WITH_TEAM.cloudflareaccess.com'],
    policyAud: ['REPLACE_WITH_ACCESS_AUD', 'REPLACE_WITH_STAGING_ACCESS_AUD'],
    accountId: ['REPLACE_WITH_ACCOUNT_ID'],
    pagesProject: ['REPLACE_WITH_PAGES_PROJECT', 'REPLACE_WITH_STAGING_PAGES_PROJECT'],
  };
  for (const [key, placeholderList] of Object.entries(placeholders)) {
    if (!values[key]) continue;
    for (const placeholder of placeholderList) {
      if (text.includes(placeholder)) {
        text = text.split(placeholder).join(values[key]);
        changed = true;
      }
    }
  }
  // 测试配置只改 env.staging 段，避免改动顶层生产名。
  const isTest = isTestConfigName(configName);
  const sectionStart = isTest ? Math.max(0, text.indexOf('"staging"')) : 0;
  // 自定义 --worker-name/--db-name 时同步配置目标，避免部署继续指向示例中的默认名称。
  for (const [key, field] of [
    ['workerName', 'name'],
    ['dbName', 'database_name'],
  ] as const) {
    if (!values[key]) continue;
    const next = replaceStringField(text, field, values[key], sectionStart);
    if (next !== text) {
      text = next;
      changed = true;
    }
  }
  if (changed) {
    fs.writeFileSync(target, text, 'utf8');
    logger.ok(`已回填 workers/${configName} 的非密配置`);
  } else {
    logger.info(`workers/${configName} 没有待回填的配置`);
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
  include?: Record<string, unknown>[];
};

type ServiceToken = {
  id: string;
  name?: string;
  client_id?: string;
};

type PagesProject = {
  name?: string;
  production_branch?: string;
  source?: { type?: string; config?: Record<string, unknown> } | null;
  build_config?: { build_command?: string; destination_dir?: string } | null;
  deployment_configs?: Record<
    string,
    { env_vars?: Record<string, { type?: string; value?: string }> }
  >;
  canonical_deployment?: { id?: string; url?: string };
};

type PendingRotation = {
  stage: 'prepared' | 'pages-written' | 'worker-written';
  oldServiceTokenId: string;
  newServiceTokenId: string;
  newServiceTokenClientId: string;
  newBuildTokenFingerprint: string;
  newRuntimeTokenFingerprint: string | null;
  createdAt: string;
};

type OwnershipRecord = {
  accountId: string;
  configName: string;
  workerName: string;
  workerHost: string;
  dbName: string;
  databaseUuid: string;
  pagesProject: string;
  githubRepo: string;
  adminEmail: string;
  accessAppId: string;
  accessAppAud: string;
  adminPolicyId: string | null;
  serviceAuthPolicyId: string | null;
  serviceTokenId: string;
  serviceTokenClientId: string;
  buildTokenFingerprint: string;
  runtimeTokenFingerprint: string | null;
  configured: boolean;
  pendingRotation?: PendingRotation;
  pendingCleanupTokenIds?: string[];
  updatedAt: string;
};

type OwnershipState = {
  version: number;
  environments: Record<string, OwnershipRecord>;
};

function stateFilePath(repoRoot: string): string {
  return path.join(repoRoot, 'workers', '.menav-setup-state.json');
}

function readState(repoRoot: string): OwnershipState {
  const file = stateFilePath(repoRoot);
  if (!fs.existsSync(file)) return { version: STATE_VERSION, environments: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new SetupError(`归属记录无法解析：${errorText(error)}；未修改任何资源`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SetupError('归属记录格式无效；未修改任何资源');
  }
  const state = parsed as OwnershipState;
  if (
    state.version !== STATE_VERSION ||
    !state.environments ||
    typeof state.environments !== 'object' ||
    Array.isArray(state.environments)
  ) {
    throw new SetupError(
      `归属记录版本或结构不受支持（需要 version ${STATE_VERSION}）；未修改任何资源`
    );
  }
  return state;
}

function writeState(repoRoot: string, state: OwnershipState): void {
  const file = stateFilePath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

// 凭证指纹用于判断轮换前后是否变化；用 scrypt 避免快速哈希被离线还原。
function tokenFingerprint(value: string): string {
  return crypto.scryptSync(value, 'menav-setup-state-v1', 32).toString('hex');
}

function uniqueIds(ids: string[]): string[] {
  return Array.from(new Set(ids.filter(Boolean)));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type ProbeSnapshot = {
  databases: { uuid: string; name: string }[];
  pagesProject: PagesProject | null;
  workerSubdomain: string;
  workerHost: string;
  workerDeployed: boolean;
  apps: AccessApp[];
  serviceTokens: ServiceToken[];
  policiesByApp: Map<string, AccessPolicy[]>;
};

async function probeCloudflare(input: {
  fetchImpl: typeof fetch;
  token: string;
  account: string;
  options: SetupOptions;
  knownAppIds: string[];
}): Promise<ProbeSnapshot> {
  const { fetchImpl, token, account, options } = input;
  const enc = encodeURIComponent(account);
  const databases = await cfList<{ uuid: string; name: string }>(
    fetchImpl,
    token,
    `/accounts/${enc}/d1/database`,
    'D1 数据库列表'
  );
  let pagesProject: PagesProject | null = null;
  try {
    pagesProject = await cf<PagesProject>(
      fetchImpl,
      token,
      'GET',
      `/accounts/${enc}/pages/projects/${encodeURIComponent(options.pagesProject)}`,
      undefined,
      'Pages 项目'
    );
  } catch (error) {
    // 只有明确的 404 才表示项目不存在；权限、限流与超时都不能当作不存在。
    if (error instanceof CfApiError && error.kind === 'not_found') pagesProject = null;
    else throw error;
  }
  let workerSubdomain = (options.workerSubdomain ?? '').trim();
  if (!workerSubdomain) {
    const info = await cf<{ subdomain?: string }>(
      fetchImpl,
      token,
      'GET',
      `/accounts/${enc}/workers/subdomain`,
      undefined,
      'workers.dev 子域'
    );
    workerSubdomain = typeof info?.subdomain === 'string' ? info.subdomain.trim() : '';
  }
  if (!workerSubdomain || !/^[a-z0-9-]+$/i.test(workerSubdomain)) {
    throw new SetupError('无法读取 workers.dev 子域，请通过 --worker-subdomain 指定');
  }
  const workerHost = `${options.workerName}.${workerSubdomain}.workers.dev`;
  const scripts = await cfList<{ id?: string; name?: string }>(
    fetchImpl,
    token,
    `/accounts/${enc}/workers/scripts`,
    'Worker 脚本列表'
  );
  const workerDeployed = scripts.some(
    (item) => item.id === options.workerName || item.name === options.workerName
  );
  const apps = await cfList<AccessApp>(
    fetchImpl,
    token,
    `/accounts/${enc}/access/apps`,
    'Access 应用列表'
  );
  const serviceTokens = await cfList<ServiceToken>(
    fetchImpl,
    token,
    `/accounts/${enc}/access/service_tokens`,
    'Service Token 列表'
  );
  const policiesByApp = new Map<string, AccessPolicy[]>();
  const appIds = new Set<string>();
  for (const app of apps) {
    if (app.domain === workerHost) appIds.add(app.id);
  }
  for (const id of input.knownAppIds) {
    if (id && apps.some((app) => app.id === id)) appIds.add(id);
  }
  for (const appId of appIds) {
    const policies = await cfList<AccessPolicy>(
      fetchImpl,
      token,
      `/accounts/${enc}/access/apps/${encodeURIComponent(appId)}/policies`,
      `Access 应用 ${appId} 的策略列表`
    );
    policiesByApp.set(appId, policies);
  }
  return {
    databases,
    pagesProject,
    workerSubdomain,
    workerHost,
    workerDeployed,
    apps,
    serviceTokens,
    policiesByApp,
  };
}

function probeErrorMessage(error: unknown): string {
  if (error instanceof SetupError) return error.message;
  if (error instanceof CfApiError) {
    switch (error.kind) {
      case 'permission':
        return `${error.message}；缺少权限或 Token 无效，未创建或修改任何资源`;
      case 'rate_limit':
        return `${error.message}；被 Cloudflare 限流（HTTP 429），未创建或修改任何资源，请稍后重试`;
      case 'timeout':
        return `${error.message}；请求超时，未创建或修改任何资源`;
      case 'network':
        return `${error.message}；无法连接 Cloudflare API，未创建或修改任何资源`;
      case 'invalid':
        return `${error.message}；响应无法确认，未创建或修改任何资源`;
      default:
        return `${error.message}；未创建或修改任何资源`;
    }
  }
  return `${errorText(error)}；未创建或修改任何资源`;
}

function validatePagesProject(project: PagesProject, expectedRepo: string): string[] {
  const errors: string[] = [];
  const source = project.source;
  if (!source || source.type !== 'github') {
    errors.push('已有 Pages 项目不是 Git 来源（可能是 Direct Upload），向导不会改写它');
    return errors;
  }
  const config = source.config ?? {};
  const [owner, repoName] = expectedRepo.split('/');
  if (config.owner !== owner || config.repo_name !== repoName) {
    errors.push(
      `已有 Pages 项目来源仓库为 ${String(config.owner ?? '未设置')}/${String(config.repo_name ?? '未设置')}，与 --github-repo ${expectedRepo} 不一致`
    );
  }
  const branch = config.production_branch ?? project.production_branch;
  if (branch !== PRODUCTION_BRANCH) {
    errors.push(
      `已有 Pages 项目生产分支为 ${String(branch ?? '未设置')}，需要 ${PRODUCTION_BRANCH}`
    );
  }
  const buildConfig = project.build_config ?? {};
  if (buildConfig.build_command !== PAGES_BUILD_COMMAND) {
    errors.push(
      `已有 Pages 项目构建命令为 ${String(buildConfig.build_command ?? '未设置')}，需要 ${PAGES_BUILD_COMMAND}`
    );
  }
  if (buildConfig.destination_dir !== PAGES_DESTINATION) {
    errors.push(
      `已有 Pages 项目输出目录为 ${String(buildConfig.destination_dir ?? '未设置')}，需要 ${PAGES_DESTINATION}`
    );
  }
  if (config.deployments_enabled !== false) {
    errors.push('已有 Pages 项目未关闭 Git 自动部署（deployments_enabled 不是 false）');
  }
  if (config.production_deployments_enabled !== false) {
    errors.push('已有 Pages 项目未关闭生产自动部署（production_deployments_enabled 不是 false）');
  }
  if (config.preview_deployment_setting !== 'none') {
    errors.push('已有 Pages 项目未关闭预览自动部署（preview_deployment_setting 不是 none）');
  }
  return errors;
}

function readPagesEnv(
  project: PagesProject | null
): Record<string, { type?: string; value?: string }> | undefined {
  const envVars = project?.deployment_configs?.production?.env_vars;
  if (!envVars || typeof envVars !== 'object' || Array.isArray(envVars)) return undefined;
  return envVars;
}

function pagesEnvIssues(
  project: PagesProject | null,
  expected: { workerHost: string; clientId?: string }
): string[] {
  const envVars = readPagesEnv(project);
  if (!envVars)
    return ['Pages 项目响应未包含生产环境变量（deployment_configs.production.env_vars）'];
  const issues: string[] = [];
  const url = envVars.MENAV_BACKEND_URL?.value;
  if (url !== `https://${expected.workerHost}`) {
    issues.push(`MENAV_BACKEND_URL 应为 https://${expected.workerHost}，实际为 ${url ?? '缺失'}`);
  }
  if (expected.clientId) {
    const client = envVars.CF_ACCESS_CLIENT_ID?.value;
    if (client !== expected.clientId) {
      issues.push(`CF_ACCESS_CLIENT_ID 与本站 Service Token 不一致（实际 ${client ?? '缺失'}）`);
    }
  }
  if (envVars.NODE_VERSION?.value !== '24') issues.push('NODE_VERSION 应为 24');
  for (const name of ['MENAV_BUILD_TOKEN', 'CF_ACCESS_CLIENT_SECRET']) {
    if (!(name in envVars)) issues.push(`缺少 Pages 环境变量 ${name}`);
  }
  return issues;
}

function findPolicy(
  policies: AccessPolicy[],
  id: string | null | undefined,
  name: string
): { policy?: AccessPolicy; conflict?: string } {
  if (id) {
    const byId = policies.find((item) => item.id === id);
    if (byId) return { policy: byId };
  }
  const byName = policies.filter((item) => item.name === name);
  if (byName.length > 1)
    return { conflict: `Access 应用存在多个同名策略 ${name}，请先在控制台清理` };
  return { policy: byName[0] };
}

function adminPolicyIssues(policy: AccessPolicy, email: string): string[] {
  const issues: string[] = [];
  if (policy.decision !== 'allow') {
    issues.push(`管理员策略 decision 应为 allow，实际为 ${policy.decision ?? '未设置'}`);
  }
  const include = Array.isArray(policy.include) ? policy.include : [];
  const allowsEmail = include.some((rule) => {
    const emailRule = (rule as { email?: { email?: string } }).email;
    return emailRule?.email === email;
  });
  if (!allowsEmail) issues.push(`管理员策略未包含管理员邮箱 ${email}`);
  for (const rule of include) {
    const record = rule as Record<string, unknown>;
    if (record.everyone) issues.push('管理员策略包含 everyone 全员放行');
    if (record.any_valid_service_token || record.service_token) {
      issues.push('管理员策略包含 Service Token 规则，不能用服务身份代替管理员');
    }
  }
  return issues;
}

function serviceAuthPolicyIssues(policy: AccessPolicy, allowedIds: string[]): string[] {
  const issues: string[] = [];
  if (policy.decision !== 'non_identity') {
    issues.push(
      `Service Auth 策略 decision 应为 non_identity，实际为 ${policy.decision ?? '未设置'}`
    );
  }
  const include = Array.isArray(policy.include) ? policy.include : [];
  if (include.length === 0) issues.push('Service Auth 策略缺少 include 规则');
  let hasOurToken = false;
  for (const rule of include) {
    if (!rule || typeof rule !== 'object') {
      issues.push('Service Auth 策略包含无效规则');
      continue;
    }
    const record = rule as Record<string, unknown>;
    if (record.any_valid_service_token) {
      issues.push('Service Auth 策略使用 any_valid_service_token，未限制到本站构建身份');
    }
    const serviceToken = record.service_token as { token_id?: unknown } | undefined;
    if (serviceToken?.token_id !== undefined) {
      const tokenId = String(serviceToken.token_id);
      if (allowedIds.includes(tokenId)) hasOurToken = true;
      else issues.push(`Service Auth 策略包含非本站 Service Token：${tokenId}`);
    }
    const otherKeys = Object.keys(record).filter((key) => key !== 'service_token');
    if (otherKeys.length > 0) {
      issues.push(`Service Auth 策略包含非 Service Token 规则：${otherKeys.join('、')}`);
    }
  }
  if (allowedIds.length > 0 && !hasOurToken)
    issues.push('Service Auth 策略未包含本站 Service Token');
  return issues;
}

async function ensurePolicy(
  fetchImpl: typeof fetch,
  token: string,
  account: string,
  appId: string,
  policies: AccessPolicy[],
  desired: { name: string; decision: string; include: Record<string, unknown>[] },
  existingId: string | null | undefined,
  label: string
): Promise<string> {
  const found = findPolicy(policies, existingId, desired.name);
  if (found.conflict) throw new SetupError(found.conflict);
  const body = {
    ...desired,
    ...(typeof found.policy?.precedence === 'number'
      ? { precedence: found.policy.precedence }
      : {}),
  };
  const base = `/accounts/${encodeURIComponent(account)}/access/apps/${encodeURIComponent(appId)}/policies`;
  if (found.policy) {
    const updated = await cf<AccessPolicy>(
      fetchImpl,
      token,
      'PUT',
      `${base}/${encodeURIComponent(found.policy.id)}`,
      body,
      `更新${label}`
    );
    return updated?.id ?? found.policy.id;
  }
  const created = await cf<AccessPolicy>(fetchImpl, token, 'POST', base, body, `创建${label}`);
  if (!created?.id) throw new SetupError(`创建${label}的响应缺少 id`);
  return created.id;
}

function buildPagesEnvVars(input: {
  workerHost: string;
  buildToken: string;
  serviceTokenClientId: string;
  serviceTokenSecret: string;
}): Record<string, { type: string; value: string }> {
  return {
    MENAV_BACKEND_URL: { type: 'plain_text', value: `https://${input.workerHost}` },
    MENAV_BUILD_TOKEN: { type: 'secret_text', value: input.buildToken },
    CF_ACCESS_CLIENT_ID: { type: 'plain_text', value: input.serviceTokenClientId },
    CF_ACCESS_CLIENT_SECRET: { type: 'secret_text', value: input.serviceTokenSecret },
    NODE_VERSION: { type: 'plain_text', value: '24' },
  };
}

async function patchPagesEnv(
  fetchImpl: typeof fetch,
  token: string,
  account: string,
  project: string,
  input: {
    workerHost: string;
    buildToken: string;
    serviceTokenClientId: string;
    serviceTokenSecret: string;
  }
): Promise<void> {
  await cf(
    fetchImpl,
    token,
    'PATCH',
    `/accounts/${encodeURIComponent(account)}/pages/projects/${encodeURIComponent(project)}`,
    {
      deployment_configs: {
        production: { env_vars: buildPagesEnvVars(input) },
      },
    },
    '更新 Pages 环境变量'
  );
}

async function verifyPagesEnv(
  fetchImpl: typeof fetch,
  token: string,
  account: string,
  project: string,
  expected: { workerHost: string; clientId: string }
): Promise<void> {
  const fresh = await cf<PagesProject>(
    fetchImpl,
    token,
    'GET',
    `/accounts/${encodeURIComponent(account)}/pages/projects/${encodeURIComponent(project)}`,
    undefined,
    '核对 Pages 环境变量'
  );
  const issues = pagesEnvIssues(fresh, expected);
  if (issues.length > 0) throw new SetupError(`Pages 环境变量核对未通过：${issues.join('；')}`);
}

async function putWorkerSecret(
  fetchImpl: typeof fetch,
  token: string,
  account: string,
  workerName: string,
  name: string,
  text: string
): Promise<void> {
  await cf(
    fetchImpl,
    token,
    'PUT',
    `/accounts/${encodeURIComponent(account)}/workers/scripts/${encodeURIComponent(workerName)}/secrets`,
    { name, text, type: 'secret_text' },
    `写入 Worker secret ${name}`
  );
}

async function deleteServiceToken(
  fetchImpl: typeof fetch,
  token: string,
  account: string,
  id: string
): Promise<void> {
  await cf(
    fetchImpl,
    token,
    'DELETE',
    `/accounts/${encodeURIComponent(account)}/access/service_tokens/${encodeURIComponent(id)}`,
    undefined,
    `删除 Service Token ${id}`
  );
}

function validateOptions(options: SetupOptions): string[] {
  const errors: string[] = [];
  if (!options.accountId || !options.teamDomain || !options.adminEmail) {
    errors.push('缺少必填参数：--account-id、--team-domain、--admin-email');
  }
  if (options.teamDomain && !/^https:\/\/[^\s/]+$/i.test(options.teamDomain.replace(/\/$/, ''))) {
    errors.push('--team-domain 必须是 https://<team>.cloudflareaccess.com 形式');
  }
  if (options.adminEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(options.adminEmail)) {
    errors.push('--admin-email 不是有效邮箱');
  }
  if (options.githubRepo && !/^[^/\s]+\/[^/\s]+$/.test(options.githubRepo)) {
    errors.push('--github-repo 必须是 owner/repo 形式');
  }
  if (isLocalConfigName(options.configName)) {
    errors.push('本地配置不需要运行安装向导');
  } else if (
    options.configName !== 'wrangler.jsonc' &&
    options.configName !== 'wrangler.test.jsonc'
  ) {
    errors.push('--config 只支持 wrangler.jsonc 或 wrangler.test.jsonc');
  }
  if (!options.workerName.trim() || !options.dbName.trim() || !options.pagesProject.trim()) {
    errors.push('--worker-name、--db-name、--pages-project 不能为空');
  }
  return errors;
}

function checkEnvironmentIsolation(input: {
  repoRoot: string;
  configName: string;
  state: OwnershipState;
  options: SetupOptions;
  section: Record<string, unknown>;
  account: string;
}): string[] {
  const { repoRoot, configName, state, options, section, account } = input;
  const errors: string[] = [];
  const d1 = getD1Binding(section);
  const d1Id = d1 && !isPlaceholderValue(d1.database_id) ? String(d1.database_id).trim() : '';
  for (const [otherName, other] of Object.entries(state.environments)) {
    if (otherName === configName) continue;
    if (other.accountId !== account) continue;
    if (
      other.workerName === options.workerName ||
      other.workerHost.split('.')[0] === options.workerName
    ) {
      errors.push(`Worker 名与 ${otherName} 冲突：${options.workerName}；不同环境必须使用独立资源`);
    }
    if (other.dbName === options.dbName) {
      errors.push(`D1 名称与 ${otherName} 冲突：${options.dbName}`);
    }
    if (other.databaseUuid && d1Id && other.databaseUuid === d1Id) {
      errors.push(`D1 database_id 与 ${otherName} 相同：${d1Id}`);
    }
    if (other.pagesProject === options.pagesProject) {
      errors.push(`Pages 项目名与 ${otherName} 冲突：${options.pagesProject}`);
    }
  }
  const siblingName = isTestConfigName(configName) ? 'wrangler.jsonc' : 'wrangler.test.jsonc';
  const siblingPath = path.join(repoRoot, 'workers', siblingName);
  if (fs.existsSync(siblingPath)) {
    try {
      const sibling = readJsonc(siblingPath);
      const siblingSection = getEffectiveConfig(sibling, siblingName);
      if (siblingSection) {
        const siblingNameValue =
          typeof siblingSection.name === 'string' ? siblingSection.name.trim() : '';
        const siblingVars = getVars(siblingSection);
        const siblingD1 = getD1Binding(siblingSection);
        const siblingD1Id =
          siblingD1 && !isPlaceholderValue(siblingD1.database_id)
            ? String(siblingD1.database_id).trim()
            : '';
        const siblingD1Name =
          siblingD1 && typeof siblingD1.database_name === 'string'
            ? siblingD1.database_name.trim()
            : '';
        const siblingPages = !isPlaceholderValue(siblingVars.CF_PAGES_PROJECT)
          ? String(siblingVars.CF_PAGES_PROJECT).trim()
          : '';
        if (siblingNameValue && siblingNameValue === options.workerName) {
          errors.push(
            `Worker 名与 ${siblingName} 相同：${options.workerName}；不同环境必须使用独立资源`
          );
        }
        if (siblingD1Name && siblingD1Name === options.dbName) {
          errors.push(`D1 名称与 ${siblingName} 相同：${options.dbName}`);
        }
        if (siblingD1Id && d1Id && siblingD1Id === d1Id) {
          errors.push(`D1 database_id 与 ${siblingName} 相同：${d1Id}`);
        }
        if (siblingPages && siblingPages === options.pagesProject) {
          errors.push(`Pages 项目名与 ${siblingName} 相同：${options.pagesProject}`);
        }
      }
    } catch (error) {
      errors.push(`${siblingName} 无法解析：${errorText(error)}`);
    }
  }
  return errors;
}

type SetupAction = 'create' | 'repair' | 'rotate' | 'resume' | 'skip';

type OwnershipResolution = {
  action: SetupAction;
  errors: string[];
  record?: OwnershipRecord;
  expectedRepo: string;
  existingD1?: { uuid: string; name: string };
  pagesExisting?: PagesProject;
  appExisting?: AccessApp;
  existingToken?: ServiceToken;
};

function resolveOwnership(input: {
  options: SetupOptions;
  record?: OwnershipRecord;
  snapshot: ProbeSnapshot;
  account: string;
  section: Record<string, unknown>;
}): OwnershipResolution {
  const { options, record, snapshot, account, section } = input;
  const errors: string[] = [];
  const expectedRepo = (options.githubRepo ?? record?.githubRepo ?? '').trim();
  const matchedApps = snapshot.apps.filter((app) => app.domain === snapshot.workerHost);
  if (matchedApps.length > 1) {
    errors.push(
      `Worker 主机 ${snapshot.workerHost} 对应多个 Access 应用（${matchedApps
        .map((app) => app.id)
        .join('、')}），请先在控制台清理`
    );
  }
  if (matchedApps.length === 1 && matchedApps[0].type && matchedApps[0].type !== 'self_hosted') {
    errors.push(
      `Worker 主机 ${snapshot.workerHost} 对应的 Access 应用类型为 ${matchedApps[0].type}，需要 self_hosted`
    );
  }

  if (!record) {
    if (options.rotate) {
      errors.push('没有可轮换的归属记录：首次安装不需要 --rotate');
    }
    const sameName = snapshot.databases.filter((db) => db.name === options.dbName);
    let existingD1: { uuid: string; name: string } | undefined;
    if (sameName.length > 1) {
      errors.push(`存在多个同名 D1 ${options.dbName}，拒绝仅凭名称认领`);
    } else if (sameName.length === 1) {
      const configD1 = getD1Binding(section);
      const boundId =
        configD1 && !isPlaceholderValue(configD1.database_id)
          ? String(configD1.database_id).trim()
          : '';
      if (boundId && boundId === sameName[0].uuid) {
        existingD1 = sameName[0];
      } else {
        errors.push(
          `已有同名 D1 ${options.dbName}（${sameName[0].uuid}）未被 workers/${options.configName} 的 database_id 绑定；拒绝仅凭通用名称认领。请把该 UUID 填入配置，或改用 --db-name 指向独立数据库`
        );
      }
    }
    let pagesExisting: PagesProject | undefined;
    if (snapshot.pagesProject) {
      if (!options.githubRepo) {
        errors.push(
          `已有 Pages 项目 ${options.pagesProject}，必须提供 --github-repo owner/repo 以核对 source、分支、构建与自动部署开关`
        );
      } else {
        const issues = validatePagesProject(snapshot.pagesProject, options.githubRepo);
        if (issues.length > 0) {
          errors.push(
            ...issues,
            '已有 Pages 项目保持原状；请停止并使用 --pages-project 指向单独项目，或按 docs/backend.md 第五节手动创建独立 Git 项目'
          );
        } else {
          pagesExisting = snapshot.pagesProject;
        }
      }
    } else if (!options.githubRepo) {
      errors.push(
        '新建 Pages 项目需要 --github-repo owner/repo（已授权的 Git 来源）；向导不会创建 Direct Upload 项目。请先在 Cloudflare Dashboard 授权 GitHub App，或手动创建独立 Git 项目后传入 --pages-project'
      );
    }
    return {
      action: 'create',
      errors,
      expectedRepo,
      existingD1,
      pagesExisting,
      appExisting: matchedApps.length === 1 ? matchedApps[0] : undefined,
    };
  }

  if (record.accountId !== account) {
    errors.push(`归属记录属于账号 ${record.accountId}，当前账号为 ${account}；拒绝覆盖`);
  }
  if (record.workerName !== options.workerName || record.workerHost !== snapshot.workerHost) {
    errors.push(
      `归属记录中的 Worker 为 ${record.workerHost}，当前参数为 ${snapshot.workerHost}；请使用相同参数或清理归属记录后重装`
    );
  }
  if (record.dbName !== options.dbName) {
    errors.push(`归属记录中的 D1 名称为 ${record.dbName}，当前参数为 ${options.dbName}`);
  }
  if (record.pagesProject !== options.pagesProject) {
    errors.push(
      `归属记录中的 Pages 项目为 ${record.pagesProject}，当前参数为 ${options.pagesProject}`
    );
  }
  if (record.adminEmail !== options.adminEmail) {
    errors.push(
      `归属记录中的管理员邮箱为 ${record.adminEmail}，当前参数为 ${options.adminEmail}；变更管理员请先手动调整 Access 策略与归属记录`
    );
  }
  if (options.githubRepo && record.githubRepo && options.githubRepo !== record.githubRepo) {
    errors.push(`归属记录中的仓库为 ${record.githubRepo}，当前参数为 ${options.githubRepo}`);
  }
  const db = snapshot.databases.find((item) => item.uuid === record.databaseUuid);
  if (!db) {
    errors.push(
      `归属记录中的 D1 ${record.dbName}（${record.databaseUuid}）不存在；保留原记录，请确认后手动恢复或删除记录`
    );
  } else if (db.name !== record.dbName) {
    errors.push(
      `归属记录中的 D1 UUID ${record.databaseUuid} 名称为 ${db.name}，与记录 ${record.dbName} 不一致`
    );
  }
  const sameNameD1 = snapshot.databases.filter((item) => item.name === record.dbName);
  if (sameNameD1.length > 1 || (sameNameD1[0] && sameNameD1[0].uuid !== record.databaseUuid)) {
    errors.push(`D1 名称 ${record.dbName} 与归属记录不一致（出现同名其他数据库），拒绝覆盖`);
  }
  if (!snapshot.pagesProject) {
    errors.push(
      `归属记录中的 Pages 项目 ${record.pagesProject} 不存在；保留原记录，请确认后手动恢复`
    );
  } else {
    const repoForCheck = (options.githubRepo ?? record.githubRepo ?? '').trim();
    const issues = repoForCheck
      ? validatePagesProject(snapshot.pagesProject, repoForCheck)
      : ['归属记录缺少仓库信息，无法核对 Pages 项目来源'];
    if (issues.length > 0) {
      errors.push(...issues, '已有 Pages 项目保持原状；请停止并使用单独项目');
    }
  }
  if (!snapshot.workerDeployed) {
    errors.push(
      `Worker ${options.workerName} 尚未部署或已删除；请先运行 npm run backend:deploy 再重试`
    );
  }
  const app = snapshot.apps.find((item) => item.id === record.accessAppId);
  if (!app) {
    errors.push(`归属记录中的 Access 应用 ${record.accessAppId} 不存在；保留原记录`);
  } else if (app.domain !== snapshot.workerHost) {
    errors.push(
      `归属记录中的 Access 应用 ${record.accessAppId} 域名为 ${app.domain ?? '未设置'}，与本站 ${snapshot.workerHost} 不一致；拒绝覆盖`
    );
  }
  if (app && record.accessAppAud && app.aud && app.aud !== record.accessAppAud) {
    errors.push('Access 应用 AUD 与归属记录不一致；拒绝覆盖');
  }
  if (matchedApps.length === 1 && matchedApps[0].id !== record.accessAppId) {
    errors.push(
      `Worker 主机 ${snapshot.workerHost} 已被另一个 Access 应用 ${matchedApps[0].id} 占用；拒绝覆盖`
    );
  }
  const existingToken = snapshot.serviceTokens.find((item) => item.id === record.serviceTokenId);
  if (
    existingToken &&
    record.serviceTokenClientId &&
    existingToken.client_id &&
    existingToken.client_id !== record.serviceTokenClientId
  ) {
    errors.push(`归属记录中的 Service Token ${record.serviceTokenId} client_id 不一致；拒绝覆盖`);
  }

  let action: SetupAction;
  if (record.pendingRotation) action = 'resume';
  else if (!record.configured) action = 'repair';
  else if (options.rotate) action = 'rotate';
  else action = 'skip';

  if (action === 'skip') {
    if (!existingToken) {
      errors.push(
        `归属记录中的 Service Token ${record.serviceTokenId} 已不存在；请显式运行 npm run backend:setup -- --rotate 重新准备凭证`
      );
    }
    if (app) {
      const policies = snapshot.policiesByApp.get(app.id) ?? [];
      const admin = findPolicy(policies, record.adminPolicyId, 'Admin identity');
      if (admin.conflict) errors.push(admin.conflict);
      else if (!admin.policy) {
        errors.push(
          'Access 应用缺少管理员身份策略（Admin identity）；请显式运行 --rotate 或手动补齐策略'
        );
      } else {
        errors.push(...adminPolicyIssues(admin.policy, options.adminEmail ?? ''));
      }
      const service = findPolicy(policies, record.serviceAuthPolicyId, 'Build service auth');
      if (service.conflict) errors.push(service.conflict);
      else if (!service.policy) {
        errors.push('Access 应用缺少构建 Service Auth 策略（Build service auth）');
      } else {
        errors.push(...serviceAuthPolicyIssues(service.policy, [record.serviceTokenId]));
      }
    }
    if (snapshot.pagesProject) {
      const envIssues = pagesEnvIssues(snapshot.pagesProject, {
        workerHost: snapshot.workerHost,
        clientId: record.serviceTokenClientId,
      });
      if (envIssues.length > 0) {
        errors.push(
          ...envIssues.map(
            (issue) =>
              `Pages 环境变量与归属记录不一致：${issue}；未自动改写，请显式运行 --rotate 或按 backend:doctor 核对`
          )
        );
      }
    }
  }

  return {
    action,
    errors,
    record,
    expectedRepo,
    existingD1: db,
    pagesExisting: snapshot.pagesProject ?? undefined,
    appExisting: app,
    existingToken,
  };
}

type ExecContext = {
  options: SetupOptions;
  repoRoot: string;
  configName: string;
  account: string;
  teamDomain: string;
  state: OwnershipState;
  snapshot: ProbeSnapshot;
  resolution: OwnershipResolution;
  fetchImpl: typeof fetch;
  token: string;
  randomBytes: (size: number) => Buffer;
  runtimeToken?: string;
  logger: Logger;
  now: () => Date;
};

async function executeCreate(ctx: ExecContext): Promise<number> {
  const { options, state, snapshot, resolution, fetchImpl, token, account, logger } = ctx;
  const enc = encodeURIComponent(account);

  let pagesProject = resolution.pagesExisting;
  if (!pagesProject) {
    const repo = options.githubRepo as string;
    const [owner, repoName] = repo.split('/');
    try {
      await cf(
        fetchImpl,
        token,
        'POST',
        `/accounts/${enc}/pages/projects`,
        {
          name: options.pagesProject,
          production_branch: PRODUCTION_BRANCH,
          build_config: {
            build_command: PAGES_BUILD_COMMAND,
            destination_dir: PAGES_DESTINATION,
          },
          source: {
            type: 'github',
            config: {
              owner,
              repo_name: repoName,
              production_branch: PRODUCTION_BRANCH,
              deployments_enabled: false,
              production_deployments_enabled: false,
              preview_deployment_setting: 'none',
              pr_comments_enabled: false,
            },
          },
        },
        '创建 Pages 项目'
      );
      logger.ok(`已创建 Pages Git 项目 ${options.pagesProject}`);
    } catch (error) {
      logger.error(`无法创建 Pages 项目 ${options.pagesProject}：${errorText(error)}`);
      logger.error(
        `请先在 Cloudflare Dashboard 授权 GitHub App 访问 ${repo}，或手动创建独立的 Git 项目（构建命令 ${PAGES_BUILD_COMMAND}，输出 ${PAGES_DESTINATION}，关闭自动部署）后传入 --pages-project；未继续创建其他资源`
      );
      return 1;
    }
  } else {
    logger.ok(
      `复用已有 Pages 项目 ${options.pagesProject}（source、分支、构建与自动部署开关匹配）`
    );
  }

  let database = resolution.existingD1;
  if (!database) {
    const created = await cf<{ uuid?: string; name?: string }>(
      fetchImpl,
      token,
      'POST',
      `/accounts/${enc}/d1/database`,
      { name: options.dbName },
      '创建 D1 数据库'
    );
    if (!created?.uuid) throw new SetupError('创建 D1 的响应缺少 uuid');
    database = { uuid: created.uuid, name: options.dbName };
    logger.ok(`已创建 D1 ${options.dbName}`);
  } else {
    logger.ok(`复用已有 D1 ${options.dbName}（配置 database_id 与 UUID 匹配）`);
  }

  let app = resolution.appExisting;
  if (!app) {
    app = await cf<AccessApp>(
      fetchImpl,
      token,
      'POST',
      `/accounts/${enc}/access/apps`,
      {
        name: 'MeNav Backend',
        type: 'self_hosted',
        domain: snapshot.workerHost,
        session_duration: '24h',
      },
      '创建 Access 应用'
    );
    if (!app?.id) throw new SetupError('创建 Access 应用的响应缺少 id');
    logger.ok(`已创建 Access 应用 ${app.id}（${snapshot.workerHost}）`);
  } else {
    logger.ok(`复用已有 Access 应用 ${app.id}（域名匹配 ${snapshot.workerHost}）`);
  }
  if (!app.aud) throw new SetupError('Access 应用响应缺少 aud，无法回填 POLICY_AUD');

  const policies = snapshot.policiesByApp.get(app.id) ?? [];
  const adminPolicyId = await ensurePolicy(
    fetchImpl,
    token,
    account,
    app.id,
    policies,
    {
      name: 'Admin identity',
      decision: 'allow',
      include: [{ email: { email: options.adminEmail } }],
    },
    null,
    '管理员身份策略'
  );
  logger.ok('已配置 Access 管理员身份策略');

  const wranglerValues = {
    databaseId: database.uuid,
    teamDomain: ctx.teamDomain,
    policyAud: app.aud,
    accountId: account,
    pagesProject: options.pagesProject,
    workerName: options.workerName,
    dbName: options.dbName,
  };

  if (!snapshot.workerDeployed) {
    fillWrangler(ctx.repoRoot, options.configName, wranglerValues, logger);
    logger.warn(
      `Worker ${options.workerName} 尚未部署：已创建或复用基础资源并回填配置；先运行 npm run backend:deploy 部署 Worker，再重新运行 npm run backend:setup 完成 Service Token 与密钥双写`
    );
    return 1;
  }

  const serviceTokenName = `menav-pages-build-${options.pagesProject}-${ctx.randomBytes(4).toString('hex')}`;
  const serviceToken = await cf<{ id?: string; client_id?: string; client_secret?: string }>(
    fetchImpl,
    token,
    'POST',
    `/accounts/${enc}/access/service_tokens`,
    { name: serviceTokenName },
    '创建 Access Service Token'
  );
  if (!serviceToken?.id || !serviceToken.client_id || !serviceToken.client_secret) {
    throw new SetupError('创建 Service Token 的响应不完整');
  }
  const serviceTokenId = serviceToken.id;
  const serviceTokenClientId = serviceToken.client_id;
  const serviceTokenSecret = serviceToken.client_secret;
  logger.ok(`已创建本站专用 Service Token ${serviceTokenId}`);

  const refreshedPolicies = await cfList<AccessPolicy>(
    fetchImpl,
    token,
    `/accounts/${enc}/access/apps/${encodeURIComponent(app.id)}/policies`,
    'Access 策略列表'
  );
  const serviceAuthPolicyId = await ensurePolicy(
    fetchImpl,
    token,
    account,
    app.id,
    refreshedPolicies,
    {
      name: 'Build service auth',
      decision: 'non_identity',
      include: [{ service_token: { token_id: serviceTokenId } }],
    },
    null,
    '构建 Service Auth 策略'
  );
  logger.ok('已配置 Access Service Auth 策略（仅允许本站构建身份）');

  const buildToken = ctx.randomBytes(32).toString('hex');
  fillWrangler(ctx.repoRoot, options.configName, wranglerValues, logger);

  const record: OwnershipRecord = {
    accountId: account,
    configName: options.configName,
    workerName: options.workerName,
    workerHost: snapshot.workerHost,
    dbName: options.dbName,
    databaseUuid: database.uuid,
    pagesProject: options.pagesProject,
    githubRepo: options.githubRepo ?? '',
    adminEmail: options.adminEmail ?? '',
    accessAppId: app.id,
    accessAppAud: app.aud,
    adminPolicyId,
    serviceAuthPolicyId,
    serviceTokenId,
    serviceTokenClientId,
    buildTokenFingerprint: tokenFingerprint(buildToken),
    runtimeTokenFingerprint: ctx.runtimeToken ? tokenFingerprint(ctx.runtimeToken) : null,
    configured: false,
    updatedAt: ctx.now().toISOString(),
  };
  state.environments[options.configName] = record;
  writeState(ctx.repoRoot, state);

  try {
    await patchPagesEnv(fetchImpl, token, account, options.pagesProject, {
      workerHost: snapshot.workerHost,
      buildToken,
      serviceTokenClientId,
      serviceTokenSecret,
    });
    await verifyPagesEnv(fetchImpl, token, account, options.pagesProject, {
      workerHost: snapshot.workerHost,
      clientId: serviceTokenClientId,
    });
    await putWorkerSecret(fetchImpl, token, account, options.workerName, 'BUILD_TOKEN', buildToken);
    if (!ctx.runtimeToken) throw new SetupError('缺少运行时 CF_API_TOKEN');
    await putWorkerSecret(
      fetchImpl,
      token,
      account,
      options.workerName,
      'CF_API_TOKEN',
      ctx.runtimeToken
    );
  } catch (error) {
    logger.error(`写入 Pages 环境变量或 Worker secret 失败：${errorText(error)}`);
    logger.warn(
      `归属记录已保留（configured=false，Service Token ${serviceTokenId}）；再次运行 npm run backend:setup 会继续修复并切换到新凭证，不会按名称删除任何 Token`
    );
    return 1;
  }

  record.configured = true;
  record.updatedAt = ctx.now().toISOString();
  state.environments[options.configName] = record;
  writeState(ctx.repoRoot, state);
  logger.ok('已写入 Worker secret（BUILD_TOKEN、CF_API_TOKEN）与 Pages 环境变量');
  logger.info(
    'secret 值无法读回；值是否一致需通过一次受控构建（管理员发布后运行 npm run backend:verify）确认，backend:doctor 只能核实名称齐全'
  );
  logger.info('下一步：npm run backend:doctor 检查，然后 npm run backend:deploy 部署 Worker');
  return 0;
}

async function retireRotation(
  ctx: ExecContext,
  record: OwnershipRecord,
  newTokenId: string,
  newClientId: string,
  newBuildHash: string,
  newRuntimeHash: string | null
): Promise<number> {
  const { options, state, fetchImpl, token, account, logger } = ctx;
  const enc = encodeURIComponent(account);
  const app = ctx.resolution.appExisting;
  if (!app?.id) {
    logger.error('归属记录对应的 Access 应用不存在，无法退役旧凭证');
    return 1;
  }
  const pending = record.pendingRotation;
  const oldTokenId = pending?.oldServiceTokenId ?? record.serviceTokenId;
  const toDelete = uniqueIds([
    oldTokenId,
    ...(record.pendingCleanupTokenIds ?? []),
    ...(pending ? [pending.newServiceTokenId] : []),
  ]).filter((id) => id !== newTokenId);

  try {
    const policies = await cfList<AccessPolicy>(
      fetchImpl,
      token,
      `/accounts/${enc}/access/apps/${encodeURIComponent(app.id)}/policies`,
      'Access 策略列表'
    );
    const serviceAuthPolicyId = await ensurePolicy(
      fetchImpl,
      token,
      account,
      app.id,
      policies,
      {
        name: 'Build service auth',
        decision: 'non_identity',
        include: [{ service_token: { token_id: newTokenId } }],
      },
      record.serviceAuthPolicyId,
      '构建 Service Auth 策略'
    );
    record.serviceAuthPolicyId = serviceAuthPolicyId;
  } catch (error) {
    logger.error(`收窄 Access Service Auth 策略失败：${errorText(error)}`);
    logger.warn(
      `新凭证已写入 Pages 与 Worker，旧 Service Token ${oldTokenId} 仍保留；再次运行 npm run backend:setup 会继续退役旧凭证`
    );
    return 1;
  }

  const remaining: string[] = [];
  for (const id of toDelete) {
    try {
      await deleteServiceToken(fetchImpl, token, account, id);
    } catch (error) {
      if (error instanceof CfApiError && error.kind === 'not_found') continue;
      remaining.push(id);
      logger.warn(`旧 Service Token ${id} 清理失败，保留待下次重试：${errorText(error)}`);
    }
  }

  record.serviceTokenId = newTokenId;
  record.serviceTokenClientId = newClientId;
  record.buildTokenFingerprint = newBuildHash;
  record.runtimeTokenFingerprint = newRuntimeHash;
  record.configured = true;
  record.pendingRotation = undefined;
  record.pendingCleanupTokenIds = remaining;
  record.updatedAt = ctx.now().toISOString();
  state.environments[options.configName] = record;
  writeState(ctx.repoRoot, state);
  logger.ok(
    `已完成凭证切换：当前 Service Token ${newTokenId}，旧凭证 ${toDelete.length > 0 ? toDelete.join('、') : '无'} 已按记录 ID 退役`
  );
  logger.info(
    'secret 值无法读回；值是否一致需通过一次受控构建（管理员发布后运行 npm run backend:verify）确认，backend:doctor 只能核实名称齐全'
  );
  return 0;
}

async function executeSwitch(ctx: ExecContext): Promise<number> {
  const { options, state, snapshot, resolution, fetchImpl, token, account, logger } = ctx;
  const record = resolution.record as OwnershipRecord;
  const enc = encodeURIComponent(account);
  const app = resolution.appExisting;
  if (!app?.id || !app.aud) {
    logger.error('归属记录对应的 Access 应用缺少 id 或 aud，未修改任何资源');
    return 1;
  }

  // Worker secret 已写入：只需核对 Pages 已切到新凭证，然后退役旧凭证。
  if (resolution.action === 'resume' && record.pendingRotation?.stage === 'worker-written') {
    const pending = record.pendingRotation;
    let pagesNow: PagesProject;
    try {
      pagesNow = await cf<PagesProject>(
        fetchImpl,
        token,
        'GET',
        `/accounts/${enc}/pages/projects/${encodeURIComponent(options.pagesProject)}`,
        undefined,
        'Pages 项目'
      );
    } catch (error) {
      logger.error(`读取 Pages 项目失败，保留待恢复状态：${errorText(error)}`);
      return 1;
    }
    const envIssues = pagesEnvIssues(pagesNow, {
      workerHost: snapshot.workerHost,
      clientId: pending.newServiceTokenClientId,
    });
    const tokenExists = snapshot.serviceTokens.some(
      (item) => item.id === pending.newServiceTokenId
    );
    if (envIssues.length === 0 && tokenExists) {
      return await retireRotation(
        ctx,
        record,
        pending.newServiceTokenId,
        pending.newServiceTokenClientId,
        pending.newBuildTokenFingerprint,
        pending.newRuntimeTokenFingerprint ?? record.runtimeTokenFingerprint
      );
    }
    // Pages 未切到记录的新凭证：走一次完整切换，把旧待清理 Token 一并退役。
  }

  const oldTokenId = record.serviceTokenId;
  const cleanupIds = uniqueIds([
    ...(record.pendingCleanupTokenIds ?? []),
    ...(record.pendingRotation ? [record.pendingRotation.newServiceTokenId] : []),
  ]).filter((id) => id !== oldTokenId);
  const runtimeToken = ctx.runtimeToken;
  const newRuntimeHash = runtimeToken
    ? tokenFingerprint(runtimeToken)
    : record.runtimeTokenFingerprint;

  const policies = await cfList<AccessPolicy>(
    fetchImpl,
    token,
    `/accounts/${enc}/access/apps/${encodeURIComponent(app.id)}/policies`,
    'Access 策略列表'
  );
  const adminPolicyId = await ensurePolicy(
    fetchImpl,
    token,
    account,
    app.id,
    policies,
    {
      name: 'Admin identity',
      decision: 'allow',
      include: [{ email: { email: options.adminEmail } }],
    },
    record.adminPolicyId,
    '管理员身份策略'
  );

  const serviceTokenName = `menav-pages-build-${options.pagesProject}-${ctx.randomBytes(4).toString('hex')}`;
  const newToken = await cf<{ id?: string; client_id?: string; client_secret?: string }>(
    fetchImpl,
    token,
    'POST',
    `/accounts/${enc}/access/service_tokens`,
    { name: serviceTokenName },
    '创建 Access Service Token'
  );
  if (!newToken?.id || !newToken.client_id || !newToken.client_secret) {
    throw new SetupError('创建 Service Token 的响应不完整');
  }
  const newTokenId = newToken.id;
  const newClientId = newToken.client_id;
  const newClientSecret = newToken.client_secret;

  const activeTokenIds = uniqueIds([oldTokenId, ...cleanupIds, newTokenId]);
  const policiesAfterAdmin = await cfList<AccessPolicy>(
    fetchImpl,
    token,
    `/accounts/${enc}/access/apps/${encodeURIComponent(app.id)}/policies`,
    'Access 策略列表'
  );
  const serviceAuthPolicyId = await ensurePolicy(
    fetchImpl,
    token,
    account,
    app.id,
    policiesAfterAdmin,
    {
      name: 'Build service auth',
      decision: 'non_identity',
      include: activeTokenIds.map((id) => ({ service_token: { token_id: id } })),
    },
    record.serviceAuthPolicyId,
    '构建 Service Auth 策略'
  );
  logger.ok(`已准备新 Service Token ${newTokenId}，新旧凭证短期并存`);

  const newBuildToken = ctx.randomBytes(32).toString('hex');
  const pending: PendingRotation = {
    stage: 'prepared',
    oldServiceTokenId: oldTokenId,
    newServiceTokenId: newTokenId,
    newServiceTokenClientId: newClientId,
    newBuildTokenFingerprint: tokenFingerprint(newBuildToken),
    newRuntimeTokenFingerprint: runtimeToken ? tokenFingerprint(runtimeToken) : null,
    createdAt: ctx.now().toISOString(),
  };
  record.adminPolicyId = adminPolicyId;
  record.serviceAuthPolicyId = serviceAuthPolicyId;
  record.pendingRotation = pending;
  record.pendingCleanupTokenIds = cleanupIds;
  record.updatedAt = ctx.now().toISOString();
  state.environments[options.configName] = record;
  writeState(ctx.repoRoot, state);

  try {
    await patchPagesEnv(fetchImpl, token, account, options.pagesProject, {
      workerHost: snapshot.workerHost,
      buildToken: newBuildToken,
      serviceTokenClientId: newClientId,
      serviceTokenSecret: newClientSecret,
    });
    await verifyPagesEnv(fetchImpl, token, account, options.pagesProject, {
      workerHost: snapshot.workerHost,
      clientId: newClientId,
    });
  } catch (error) {
    logger.error(`切换 Pages 环境变量失败：${errorText(error)}`);
    logger.warn(
      `旧 Service Token ${oldTokenId} 保持有效、未删除；归属记录保留未完成轮换（非敏感恢复点）。再次运行 npm run backend:setup 会使用新凭证重试`
    );
    return 1;
  }
  pending.stage = 'pages-written';
  record.updatedAt = ctx.now().toISOString();
  writeState(ctx.repoRoot, state);

  try {
    await putWorkerSecret(
      fetchImpl,
      token,
      account,
      options.workerName,
      'BUILD_TOKEN',
      newBuildToken
    );
    if (runtimeToken) {
      await putWorkerSecret(
        fetchImpl,
        token,
        account,
        options.workerName,
        'CF_API_TOKEN',
        runtimeToken
      );
    }
  } catch (error) {
    logger.error(`写入 Worker secret 失败：${errorText(error)}`);
    logger.warn(
      `旧 Service Token ${oldTokenId} 保持有效、未删除；归属记录保留未完成轮换（非敏感恢复点）。再次运行 npm run backend:setup 会重新切换 Pages 与 Worker 凭证`
    );
    return 1;
  }
  pending.stage = 'worker-written';
  record.updatedAt = ctx.now().toISOString();
  writeState(ctx.repoRoot, state);

  return await retireRotation(
    ctx,
    record,
    newTokenId,
    newClientId,
    tokenFingerprint(newBuildToken),
    newRuntimeHash
  );
}

async function resolveInstallToken(env: NodeJS.ProcessEnv, deps: SetupDeps): Promise<string> {
  const fromEnv = (env.CLOUDFLARE_API_TOKEN ?? '').trim();
  if (fromEnv) return fromEnv;
  return (await (deps.promptToken ?? promptHidden)('Cloudflare API Token（输入不回显）: ')).trim();
}

async function resolveRuntimeToken(
  env: NodeJS.ProcessEnv,
  deps: SetupDeps,
  installToken: string,
  required: boolean
): Promise<{ token?: string; error?: string }> {
  let value = (env.MENAV_RUNTIME_CF_API_TOKEN ?? '').trim();
  if (!value && required) {
    value = (
      await (deps.promptRuntimeToken ?? promptHidden)(
        '运行时 CF_API_TOKEN（Pages Edit，输入不回显）: '
      )
    ).trim();
  }
  if (!value) {
    if (required) {
      return {
        error:
          '缺少运行时 CF_API_TOKEN：设置 MENAV_RUNTIME_CF_API_TOKEN（仅授予目标账号 Pages 权限），且必须与安装用 CLOUDFLARE_API_TOKEN 分离',
      };
    }
    return {};
  }
  if (value === installToken) {
    return {
      error: '安装身份 CLOUDFLARE_API_TOKEN 与运行时 CF_API_TOKEN 必须分离，不能使用同一个 Token',
    };
  }
  return { token: value };
}

type CheckFinding = { level: 'ok' | 'warn' | 'error' | 'info'; message: string };

async function runCheckReport(input: {
  options: SetupOptions;
  repoRoot: string;
  configName: string;
  section: Record<string, unknown>;
  d1BindingName: string;
  record?: OwnershipRecord;
  snapshot: ProbeSnapshot;
  deps: SetupDeps;
  env: NodeJS.ProcessEnv;
  installToken: string;
  logger: Logger;
}): Promise<number> {
  const { options, repoRoot, configName, section, d1BindingName, record, snapshot, deps, logger } =
    input;
  const findings: CheckFinding[] = [];
  const add = (level: CheckFinding['level'], message: string) => {
    findings.push({ level, message });
    logger[level](message);
  };
  const vars = getVars(section);
  const workerHost = snapshot.workerHost;

  const runtimeEnv = (input.env.MENAV_RUNTIME_CF_API_TOKEN ?? '').trim();
  if (runtimeEnv && runtimeEnv === input.installToken) {
    add(
      'error',
      '安装身份 CLOUDFLARE_API_TOKEN 与运行时 CF_API_TOKEN 不能使用同一个 Token，请分离'
    );
  } else if (runtimeEnv) {
    add('ok', '运行时 CF_API_TOKEN 已提供且与安装身份分离');
  } else if (!record || !record.configured) {
    add(
      'warn',
      '首次运行需要设置 MENAV_RUNTIME_CF_API_TOKEN（仅授予目标账号 Pages 权限，与安装身份分离）'
    );
  }

  const missingVars: string[] = [];
  if (isPlaceholderValue(vars.TEAM_DOMAIN)) missingVars.push('TEAM_DOMAIN');
  if (isPlaceholderValue(vars.POLICY_AUD)) missingVars.push('POLICY_AUD');
  if (isPlaceholderValue(vars.CF_ACCOUNT_ID)) missingVars.push('CF_ACCOUNT_ID');
  if (isPlaceholderValue(vars.CF_PAGES_PROJECT)) missingVars.push('CF_PAGES_PROJECT');
  if (missingVars.length === 0) add('ok', `workers/${configName} 必要变量已填写`);
  else
    add('info', `workers/${configName} 待回填：${missingVars.join('、')}（首次运行 setup 会写入）`);

  if (!record) add('info', '尚无归属记录，首次运行 setup 会认领或创建资源');
  else {
    add(
      'ok',
      `归属记录：账号 ${record.accountId}，D1 ${record.databaseUuid}，Access 应用 ${record.accessAppId}，Service Token ${record.serviceTokenId}`
    );
    if (record.pendingRotation) {
      add(
        'warn',
        `存在未完成的凭证轮换（阶段 ${record.pendingRotation.stage}），重新运行 setup 会继续`
      );
    }
  }

  const sameNameD1 = snapshot.databases.filter((db) => db.name === options.dbName);
  if (sameNameD1.length === 0) {
    add('info', `D1 ${options.dbName} 不存在，具备权限时 setup 会创建`);
  } else if (sameNameD1.length > 1) {
    add('error', `存在多个同名 D1 ${options.dbName}`);
  } else if (record) {
    if (record.databaseUuid === sameNameD1[0].uuid) {
      add('ok', `D1 ${options.dbName} 归属匹配（${record.databaseUuid}）`);
    } else {
      add('error', `D1 ${options.dbName} 与归属记录 UUID 不一致（实际 ${sameNameD1[0].uuid}）`);
    }
  } else {
    const configD1 = getD1Binding(section);
    const boundId =
      configD1 && !isPlaceholderValue(configD1.database_id)
        ? String(configD1.database_id).trim()
        : '';
    if (boundId && boundId === sameNameD1[0].uuid) {
      add('ok', `D1 ${options.dbName} 与配置 database_id 绑定匹配`);
    } else {
      add('error', `已有同名 D1 ${options.dbName} 未被配置绑定，setup 会拒绝仅凭名称认领`);
    }
  }

  const expectedRepo = (options.githubRepo ?? record?.githubRepo ?? '').trim();
  if (!snapshot.pagesProject) {
    if (expectedRepo) {
      add('info', `Pages 项目 ${options.pagesProject} 不存在，具备已授权 Git 来源时 setup 会创建`);
    } else {
      add('error', 'Pages 项目不存在且未提供 --github-repo；新建需要已授权的 Git 来源与明确仓库');
    }
  } else if (!expectedRepo) {
    add('error', '已有 Pages 项目，但未提供 --github-repo，无法核对 source 与仓库');
  } else {
    const issues = validatePagesProject(snapshot.pagesProject, expectedRepo);
    if (issues.length === 0) {
      add(
        'ok',
        `Pages 项目 ${options.pagesProject} 来源、分支、构建命令、输出目录与自动部署开关匹配`
      );
    } else {
      issues.forEach((issue) => add('error', issue));
    }
  }

  if (snapshot.workerDeployed) add('ok', `Worker ${options.workerName} 已部署`);
  else
    add(
      'warn',
      `Worker ${options.workerName} 尚未部署；先运行 npm run backend:deploy 再完成密钥写入`
    );

  const matched = snapshot.apps.filter((app) => app.domain === workerHost);
  const app = record
    ? (snapshot.apps.find((item) => item.id === record.accessAppId) ?? matched[0])
    : matched[0];
  if (matched.length > 1) add('error', `Worker 主机 ${workerHost} 对应多个 Access 应用`);
  if (!app) {
    add('info', `Access 应用不存在（${workerHost}），setup 会创建`);
  } else {
    if (app.domain !== workerHost) {
      add(
        'error',
        `Access 应用 ${app.id} 域名 ${app.domain ?? '未设置'} 与本站 ${workerHost} 不一致`
      );
    } else {
      add('ok', `Access 应用 ${app.id} 绑定 ${workerHost}`);
    }
    const policies = snapshot.policiesByApp.get(app.id) ?? [];
    const admin = findPolicy(policies, record?.adminPolicyId, 'Admin identity');
    if (admin.conflict) add('error', admin.conflict);
    else if (!admin.policy) add('warn', '缺少管理员身份策略（Admin identity），setup 会创建');
    else {
      const issues = adminPolicyIssues(admin.policy, options.adminEmail ?? '');
      if (issues.length === 0) {
        add('ok', `管理员身份策略仅允许 ${options.adminEmail}（decision allow）`);
      } else {
        issues.forEach((issue) => add('error', issue));
      }
    }
    const service = findPolicy(policies, record?.serviceAuthPolicyId, 'Build service auth');
    if (service.conflict) add('error', service.conflict);
    else if (!service.policy)
      add('warn', '缺少构建 Service Auth 策略（Build service auth），setup 会创建');
    else {
      const allowed = record ? [record.serviceTokenId] : [];
      const issues = serviceAuthPolicyIssues(service.policy, allowed);
      if (issues.length === 0) add('ok', 'Service Auth 策略仅允许本站构建身份');
      else issues.forEach((issue) => add('error', issue));
    }
  }

  if (record) {
    const token = snapshot.serviceTokens.find((item) => item.id === record.serviceTokenId);
    if (token) add('ok', `Service Token ${record.serviceTokenId} 存在`);
    else
      add(
        'error',
        `归属记录中的 Service Token ${record.serviceTokenId} 不存在；需显式 --rotate 重新准备`
      );
  } else {
    add('info', '首次运行 setup 会创建本站专用 Service Token（不按通用名称认领或删除已有 Token）');
  }

  if (snapshot.pagesProject) {
    const envIssues = pagesEnvIssues(snapshot.pagesProject, {
      workerHost,
      clientId: record?.serviceTokenClientId,
    });
    if (envIssues.length === 0) {
      add('ok', 'Pages 生产环境变量名与可读值齐全，MENAV_BACKEND_URL 指向本站 Worker');
    } else {
      envIssues.forEach((issue) =>
        add(record?.configured ? 'error' : 'warn', `Pages 环境变量：${issue}`)
      );
    }
    if (snapshot.pagesProject.canonical_deployment?.id) {
      add(
        'ok',
        `Pages 已有生产部署 ${snapshot.pagesProject.canonical_deployment.id}；发布后运行 npm run backend:verify 核对版本`
      );
    } else {
      add('info', 'Pages 尚无生产部署；首次发布需管理员登录管理台导入 seed 并点击「立即发布」');
    }
  }

  if (sameNameD1.length === 1) {
    const d1Query =
      deps.d1Query ??
      (async (sql: string) =>
        Promise.resolve(defaultD1Query({ repoRoot, configName, sql, binding: d1BindingName })));
    try {
      const tableRows = await d1Query(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${CORE_D1_TABLES.map(
          (name) => `'${name}'`
        ).join(', ')})`
      );
      const present = new Set(tableRows.map((row) => String(row.name ?? '')));
      const missing = CORE_D1_TABLES.filter((name) => !present.has(name));
      if (missing.length === 0) {
        add('ok', 'D1 迁移已就绪（核心表齐全）');
      } else {
        add(
          'info',
          `D1 尚未迁移（缺少表：${missing.join('、')}）；Worker 首次请求会自动建表，首次发布前请先访问 Worker 完成迁移`
        );
      }
      if (present.has('pages')) {
        const countRows = await d1Query('SELECT COUNT(*) AS count FROM pages');
        const count = Number(countRows[0]?.count ?? 0);
        if (!Number.isFinite(count)) {
          add('info', 'D1 页面数量无法解析，空库状态未确认');
        } else if (count === 0) {
          add(
            'ok',
            'D1 为空库，可经授权管理员登录后台导入 seed（npm run backend:seed 只生成本地文件）'
          );
        } else {
          add(
            'warn',
            `D1 已有 ${count} 条页面；导入 seed 会整体替换，需先导出备份并经管理员确认 reset`
          );
        }
      }
    } catch (error) {
      add('info', `D1 迁移与空库状态未检查：${errorText(error)}`);
    }
  } else {
    add('info', 'D1 尚不存在，迁移与空库状态未检查');
  }

  const devVars = readEnvFile(path.join(repoRoot, 'workers', '.dev.vars'));
  if (
    devVars.ALLOW_INSECURE_DEV === '1' &&
    (isPlaceholderValue(vars.TEAM_DOMAIN) || isPlaceholderValue(vars.POLICY_AUD))
  ) {
    add(
      'error',
      'Access 变量缺失且 workers/.dev.vars 启用 ALLOW_INSECURE_DEV=1；生产/测试首发禁止使用不安全开发模式，请补齐 Access 配置并使用真实管理员登录'
    );
  } else if (devVars.ALLOW_INSECURE_DEV === '1') {
    add(
      'info',
      'workers/.dev.vars 含 ALLOW_INSECURE_DEV=1，仅本地开发使用；部署后的 Worker 不读取，首发使用真实管理员登录'
    );
  }

  add('info', '首次发布必须使用真实管理员身份登录管理台；禁止用 Service Token 冒充管理员');
  add(
    'info',
    'Worker secret 与 Pages secret 的值无法读回；值一致性需通过一次受控构建（管理员发布后运行 npm run backend:verify）验证，backend:doctor 只能核实名称齐全'
  );

  return findings.some((item) => item.level === 'error') ? 1 : 0;
}

export async function runSetup(
  options: SetupOptions,
  repoRoot: string,
  deps: SetupDeps = {}
): Promise<number> {
  const logger = deps.logger ?? log;
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const randomBytes = deps.randomBytes ?? ((size: number) => crypto.randomBytes(size));
  const now = deps.now ?? (() => new Date());
  const plan = [
    '核对参数、权限、归属记录与部署状态（完整分页，不完整时不创建资源）',
    `创建或复用 D1 数据库 ${options.dbName}（首次认领必须与本地配置绑定一致）`,
    `创建或复用 Pages Git 项目 ${options.pagesProject}（构建命令 ${PAGES_BUILD_COMMAND}，输出 ${PAGES_DESTINATION}，关闭自动部署）`,
    '读取 workers.dev 子域并创建或复用 Access 应用（管理员身份策略与仅限本站构建身份的 Service Auth 策略）',
    '生成 BUILD_TOKEN 并双写 Worker secret 与 Pages 环境变量；运行时 CF_API_TOKEN 与安装身份分离',
    `回填 workers/${options.configName} 非密配置`,
  ];
  if (options.dryRun) {
    if (options.check || options.rotate) {
      logger.error('--dry-run 不能与 --check 或 --rotate 同时使用');
      return 1;
    }
    logger.info(
      'dry-run 离线说明（未经核验：不读取凭证、不发请求，也不验证参数、权限、归属或部署状态）：'
    );
    plan.forEach((step, index) => console.log(`  ${index + 1}. ${step}`));
    return 0;
  }
  if (options.check && options.rotate) {
    logger.error('--check 与 --rotate 不能同时使用');
    return 1;
  }

  const paramErrors = validateOptions(options);
  if (paramErrors.length > 0) {
    paramErrors.forEach((message) => logger.error(message));
    printUsage();
    return 1;
  }
  const account = (options.accountId ?? '').trim();
  const teamDomain = (options.teamDomain ?? '').replace(/\/$/, '');
  const configName = options.configName;
  const configPath = path.join(repoRoot, 'workers', configName);
  if (!fs.existsSync(configPath)) {
    logger.error(`缺少 workers/${configName}，先运行 npm run backend:init`);
    return 1;
  }
  let config: Record<string, unknown>;
  try {
    config = readJsonc(configPath);
  } catch (error) {
    logger.error(`workers/${configName} 无法解析：${errorText(error)}`);
    return 1;
  }
  const section = getEffectiveConfig(config, configName);
  if (!section) {
    logger.error(
      `workers/${configName} 缺少 ${isTestConfigName(configName) ? 'env.staging' : '配置内容'}`
    );
    return 1;
  }

  const installToken = await resolveInstallToken(env, deps);
  if (!installToken) {
    logger.error('未提供 API Token');
    return 1;
  }

  let state: OwnershipState;
  try {
    state = readState(repoRoot);
  } catch (error) {
    logger.error(errorText(error));
    return 1;
  }
  const record = state.environments[configName];

  // 非 check 模式先校验运行时 Token，避免在凭证不可用或未分离时发起任何请求。
  const runtimeRequiredEarly = !options.check && (!record || !record.configured);
  const runtime = options.check
    ? { token: undefined as string | undefined }
    : await resolveRuntimeToken(env, deps, installToken, runtimeRequiredEarly);
  if (runtime.error) {
    logger.error(runtime.error);
    return 1;
  }

  const isolationErrors = checkEnvironmentIsolation({
    repoRoot,
    configName,
    state,
    options,
    section,
    account,
  });
  if (isolationErrors.length > 0) {
    isolationErrors.forEach((message) => logger.error(message));
    logger.error('检测到环境资源冲突，未创建或修改任何资源');
    return 1;
  }

  let snapshot: ProbeSnapshot;
  try {
    snapshot = await probeCloudflare({
      fetchImpl,
      token: installToken,
      account,
      options,
      knownAppIds: record ? [record.accessAppId] : [],
    });
  } catch (error) {
    logger.error(probeErrorMessage(error));
    return 1;
  }

  if (options.check) {
    const d1 = getD1Binding(section);
    const d1BindingName =
      d1 && typeof d1.binding === 'string' && d1.binding.trim() ? d1.binding.trim() : 'DB';
    return await runCheckReport({
      options,
      repoRoot,
      configName,
      section,
      d1BindingName,
      record,
      snapshot,
      deps,
      env,
      installToken,
      logger,
    });
  }

  const resolution = resolveOwnership({ options, record, snapshot, account, section });
  if (resolution.errors.length > 0) {
    resolution.errors.forEach((message) => logger.error(message));
    logger.error('归属校验未通过，未创建或修改任何资源；已有资源保持原状');
    return 1;
  }

  if (resolution.action === 'skip') {
    const current = resolution.record as OwnershipRecord;
    let cleaned = false;
    const pendingCleanup = current.pendingCleanupTokenIds ?? [];
    if (pendingCleanup.length > 0) {
      const remaining: string[] = [];
      for (const id of pendingCleanup) {
        if (id === current.serviceTokenId) continue;
        try {
          await deleteServiceToken(fetchImpl, installToken, account, id);
        } catch (error) {
          if (error instanceof CfApiError && error.kind === 'not_found') continue;
          remaining.push(id);
          logger.warn(`旧 Service Token ${id} 清理失败，保留待下次重试`);
        }
      }
      current.pendingCleanupTokenIds = remaining;
      current.updatedAt = now().toISOString();
      state.environments[configName] = current;
      writeState(repoRoot, state);
      cleaned = true;
    }
    logger.ok(
      `现有配置有效，跳过写入（未轮换凭证）${cleaned ? '；已清理记录的旧 Service Token' : ''}`
    );
    logger.info(
      'secret 值无法读回；值是否一致需通过一次受控构建（管理员发布后运行 npm run backend:verify）确认，backend:doctor 只能核实名称齐全'
    );
    return 0;
  }

  let runtimeForSwitch = runtime.token;
  // 轮换时只有传入不同的运行时 Token 才重写 Worker secret；未变化时保持原值不轮换。
  if (
    (resolution.action === 'rotate' || resolution.action === 'resume') &&
    runtimeForSwitch &&
    resolution.record &&
    resolution.record.runtimeTokenFingerprint === tokenFingerprint(runtimeForSwitch)
  ) {
    runtimeForSwitch = undefined;
  }

  const ctx: ExecContext = {
    options,
    repoRoot,
    configName,
    account,
    teamDomain,
    state,
    snapshot,
    resolution,
    fetchImpl,
    token: installToken,
    randomBytes,
    runtimeToken: runtimeForSwitch,
    logger,
    now,
  };
  try {
    if (resolution.action === 'create') return await executeCreate(ctx);
    return await executeSwitch(ctx);
  } catch (error) {
    logger.error(`安装向导中断：${errorText(error)}`);
    return 1;
  }
}

function printUsage(): void {
  console.log(
    '用法：npm run backend:setup -- --account-id <id> --team-domain <https://team.cloudflareaccess.com> --admin-email <邮箱> [--config wrangler.jsonc] [--worker-name <名>] [--db-name <名>] [--pages-project <名>] [--github-repo <owner/repo>] [--worker-subdomain <subdomain>] [--check | --dry-run | --rotate]'
  );
  console.log(
    '  安装身份 Token 从环境变量 CLOUDFLARE_API_TOKEN 读取或交互隐藏输入，不写入仓库与日志'
  );
  console.log(
    '  运行时 CF_API_TOKEN 从 MENAV_RUNTIME_CF_API_TOKEN 读取或交互隐藏输入，必须与安装身份分离'
  );
  console.log('  --worker-subdomain  手动指定 workers.dev 子域（默认通过 API 读取）');
  console.log('  --config  目标配置，只支持 wrangler.jsonc（生产）或 wrangler.test.jsonc（测试）');
  console.log('  --dry-run  只输出离线说明并标明未经核验，不读取凭证、不发请求');
  console.log('  --check  只读核对参数、权限、归属、部署状态与首发条件，不写入任何资源');
  console.log('  --rotate  显式轮换本站凭证（新旧短期并存，切换验证后按记录 ID 退役旧凭证）');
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
