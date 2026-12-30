import fs from 'node:fs';
import path from 'node:path';

import { createLogger, isVerbose, startTimer } from '../src/lib/logging/logger.ts';
import { ensureSupportedNodeVersion } from './lib/node-version.ts';

const { diagnoseConfigDirectory, formatConfigDiagnostic, getConfigDiagnosticErrors } =
  require('../src/lib/config/diagnostics.ts') as {
    diagnoseConfigDirectory: (
      dirPath: string,
      options?: { rootDir?: string }
    ) => Array<{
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
    getConfigDiagnosticErrors: (diagnostics: unknown[]) => unknown[];
  };

const log = createLogger('config:doctor');
const USAGE = '用法：npm run config:doctor [-- --dir <配置目录>]';

function resolveTargetDir(argv: string[]): string | null {
  let dirArg: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dir') {
      dirArg = argv[index + 1];
      index += 1;
      if (!dirArg) throw new Error('--dir 缺少目录路径');
      continue;
    }
    if (arg.startsWith('--dir=')) {
      dirArg = arg.slice('--dir='.length);
      if (!dirArg) throw new Error('--dir 缺少目录路径');
      continue;
    }
    if (arg === '--help' || arg === '-h') return '--help';
    throw new Error(`未知参数：${arg}`);
  }

  if (dirArg) return dirArg;

  const override = String(process.env.MENAV_CONFIG_DIR || '').trim();
  if (override) return override;
  if (fs.existsSync(path.join('config', 'user'))) return path.join('config', 'user');
  if (fs.existsSync(path.join('config', '_default'))) return path.join('config', '_default');
  return null;
}

async function main() {
  const elapsedMs = startTimer();
  const repoRoot = path.resolve(__dirname, '..');

  if (!ensureSupportedNodeVersion({ repoRoot, log, command: 'npm run config:doctor' })) {
    process.exitCode = 1;
    return;
  }

  let target: string | null;
  try {
    target = resolveTargetDir(process.argv.slice(2));
  } catch (error) {
    log.error('参数无效', { message: error instanceof Error ? error.message : String(error) });
    console.log(USAGE);
    process.exitCode = 1;
    return;
  }

  if (target === '--help') {
    console.log(USAGE);
    return;
  }

  const diagnostics = target
    ? diagnoseConfigDirectory(target, { rootDir: process.cwd() })
    : diagnoseConfigDirectory('config/user', { rootDir: process.cwd() });

  if (diagnostics.length === 0) {
    log.ok('未发现配置问题', { dir: target || 'config/user', ms: elapsedMs() });
    return;
  }

  diagnostics.forEach((diagnostic) => {
    console.log(formatConfigDiagnostic(diagnostic));
  });

  const errors = getConfigDiagnosticErrors(diagnostics);
  const warnings = diagnostics.length - errors.length;
  if (errors.length > 0) {
    log.error('配置诊断发现错误（只读检查，未修改任何文件）', {
      errors: errors.length,
      warnings,
      dir: target || 'config/user',
    });
    process.exitCode = 1;
    return;
  }

  log.warn('配置诊断发现提示（只读检查，未修改任何文件）', {
    warnings,
    dir: target || 'config/user',
  });
}

if (require.main === module) {
  main().catch((error) => {
    log.error('诊断失败', { message: error instanceof Error ? error.message : String(error) });
    if (isVerbose() && error instanceof Error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  resolveTargetDir,
};
