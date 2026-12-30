import path from 'node:path';

import { startPreviewServer } from '../src/lib/bookmarks/preview-server.ts';
import { createLogger, isVerbose, startTimer } from '../src/lib/logging/logger.ts';
import { ensureSupportedNodeVersion } from './lib/node-version.ts';

const log = createLogger('import-preview');
const DEFAULT_PORT = 4173;
const USAGE = [
  '用法：npm run import-preview [-- --port <端口>] [-- --host 127.0.0.1]',
  '',
  '启动本机书签导入预览页面（仅监听回环地址，不上传、不访问外部网络）。',
  '在页面中选择浏览器导出的书签 HTML，预览差异后下载 YAML/配置包或应用到本地配置。',
].join('\n');

type CliOptions = {
  port: number;
  host: string;
};

function parseInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseArgs(argv: string[]): CliOptions | 'help' {
  let port = DEFAULT_PORT;
  let host = '127.0.0.1';
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return 'help';
    if (arg === '--port' || arg === '-p') {
      const value = argv[index + 1];
      index += 1;
      const parsed = value === undefined ? null : parseInteger(value);
      if (parsed === null) throw new Error('--port 需要非负整数');
      port = parsed;
      continue;
    }
    if (arg.startsWith('--port=')) {
      const parsed = parseInteger(arg.slice('--port='.length));
      if (parsed === null) throw new Error('--port 需要非负整数');
      port = parsed;
      continue;
    }
    if (arg === '--host') {
      const value = argv[index + 1];
      index += 1;
      if (!value) throw new Error('--host 缺少地址');
      host = value;
      continue;
    }
    if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
      if (!host) throw new Error('--host 缺少地址');
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return { port, host };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<void> {
  const elapsedMs = startTimer();
  const repoRoot = path.resolve(__dirname, '..');
  if (!ensureSupportedNodeVersion({ repoRoot, log, command: 'npm run import-preview' })) {
    process.exitCode = 1;
    return;
  }

  let options: CliOptions | 'help';
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    log.error('参数无效', { message: getErrorMessage(error) });
    console.log(USAGE);
    process.exitCode = 1;
    return;
  }
  if (options === 'help') {
    console.log(USAGE);
    return;
  }

  try {
    const started = await startPreviewServer({
      rootDir: process.cwd(),
      assetRoot: repoRoot,
      host: options.host,
      port: options.port,
    });
    log.ok('本地书签导入预览就绪', {
      url: started.url,
      root: path.relative(repoRoot, process.cwd()) || '.',
      ms: elapsedMs(),
    });
    console.log(`在浏览器打开：${started.url}（按 Ctrl+C 停止）`);

    let shuttingDown = false;
    const shutdown = (signal: NodeJS.Signals): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      log.info('正在关闭本地服务...', { signal });
      const exitCode = signal === 'SIGINT' ? 130 : 0;
      const forceTimer = setTimeout(() => process.exit(exitCode), 2000);
      if (typeof forceTimer.unref === 'function') forceTimer.unref();
      void started.close().then(() => {
        clearTimeout(forceTimer);
        process.exit(exitCode);
      });
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
  } catch (error) {
    log.error('启动失败', { message: getErrorMessage(error) });
    if (isVerbose() && error instanceof Error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  void main();
}

export { parseArgs };
