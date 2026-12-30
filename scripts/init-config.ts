import path from 'node:path';

import { createLogger, isVerbose, startTimer } from '../src/lib/logging/logger.ts';
import { ensureSupportedNodeVersion } from './lib/node-version.ts';

const { ensureUserConfigInitialized } = require('../src/lib/config/init.ts') as {
  ensureUserConfigInitialized: (options?: { template?: 'default' | 'minimal' }) => {
    initialized: boolean;
    source: string;
    template: string;
  };
};
const { diagnoseConfigDirectory, formatConfigDiagnostic } =
  require('../src/lib/config/diagnostics.ts') as {
    diagnoseConfigDirectory: (dirPath: string) => Array<{
      severity: string;
      code: string;
      file: string;
      field: string;
      navigationId?: string;
      pageId?: string;
      reason: string;
      fix: string;
    }>;
    formatConfigDiagnostic: (diagnostic: unknown) => string;
  };

const log = createLogger('init-config');
const TEMPLATES = ['default', 'minimal'] as const;
type TemplateName = (typeof TEMPLATES)[number];

const USAGE = [
  '用法：npm run init-config [-- --template default|minimal]',
  '  default（无参数兼容路径）：从 config/_default 复制完整示例配置到 config/user',
  '  minimal（新站推荐）：仅含常用与书签，内置文楷，本地图标，不请求外部图标',
].join('\n');

type ParsedArgs = { template: TemplateName | undefined; help: boolean };

function parseArgs(argv: string[]): ParsedArgs {
  let template: string | undefined;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--template') {
      template = argv[index + 1];
      index += 1;
      if (!template) throw new Error('--template 缺少模板名称');
      continue;
    }
    if (arg.startsWith('--template=')) {
      template = arg.slice('--template='.length);
      if (!template) throw new Error('--template 缺少模板名称');
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }

  if (template !== undefined && !TEMPLATES.includes(template as TemplateName)) {
    throw new Error(`未知模板：${template}；可选值：${TEMPLATES.join('、')}`);
  }

  return { template: template as TemplateName | undefined, help };
}

function reportExistingConfig(): void {
  const diagnostics = diagnoseConfigDirectory('config/user');
  diagnostics.forEach((diagnostic) => {
    log.warn('已有配置诊断', { detail: formatConfigDiagnostic(diagnostic).replace(/\n/g, ' | ') });
  });
  if (diagnostics.length > 0) {
    log.info('运行 npm run config:doctor 查看完整只读报告与最小修复片段');
  }
}

async function main() {
  const elapsedMs = startTimer();
  const repoRoot = path.resolve(__dirname, '..');

  if (!ensureSupportedNodeVersion({ repoRoot, log, command: 'npm run init-config' })) {
    process.exitCode = 1;
    return;
  }

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    log.error('参数无效', { message: error instanceof Error ? error.message : String(error) });
    console.log(USAGE);
    process.exitCode = 1;
    return;
  }

  if (parsed.help) {
    console.log(USAGE);
    return;
  }

  if (!parsed.template) {
    log.info('新站推荐最小个人模板：npm run init-config -- --template minimal（仅含常用与书签）');
  }

  const result = ensureUserConfigInitialized({ template: parsed.template });
  if (result.source === 'existing') {
    log.ok('config/user 已存在，跳过初始化以避免覆盖用户配置', { ms: elapsedMs() });
    reportExistingConfig();
    return;
  }

  log.ok('完成', { ms: elapsedMs(), source: result.source, template: result.template });
}

if (require.main === module) {
  main().catch((error) => {
    log.error('初始化失败', { message: error instanceof Error ? error.message : String(error) });
    if (isVerbose() && error instanceof Error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  parseArgs,
};
