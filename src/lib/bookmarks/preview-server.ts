// 本地可视化书签导入服务：只监听回环地址，页面资源与 API 全部同源，不代理或转发任何外部请求。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { createLogger, isVerbose } from '../logging/logger.ts';
import {
  applyPreviewYaml,
  createPreviewBackup,
  getConfigFiles,
  getPreviewState,
  undoPreviewBackup,
} from './preview-store.ts';
import type { ApplyMeta } from './preview-store.ts';

type PreviewServerOptions = {
  rootDir: string;
  assetRoot?: string;
  host?: string;
  port?: number;
};

type StartedPreviewServer = {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
};

type EsbuildBuildResult = { outputFiles?: Array<{ text: string }>; errors?: unknown[] };
type EsbuildLike = {
  build: (options: Record<string, unknown>) => Promise<EsbuildBuildResult>;
};

type PreviewAssets = {
  html: string;
  css: string;
  appJs: string;
  workerJs: string;
};

type PreviewRequestContext = {
  rootDir: string;
  assets: PreviewAssets;
};

const log = createLogger('import-preview');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const MAX_BODY_BYTES = 12_000_000;
const DEFAULT_ASSET_ROOT = path.resolve(__dirname, '..', '..', '..');

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function loadEsbuild(): EsbuildLike {
  try {
    return require('esbuild') as EsbuildLike;
  } catch {
    throw new Error('未找到 esbuild，请先执行 npm install。');
  }
}

async function buildPreviewAssets(assetRoot: string): Promise<PreviewAssets> {
  const uiDir = path.join(assetRoot, 'src', 'local-import-preview');
  const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(uiDir, 'styles.css'), 'utf8');
  const esbuild = loadEsbuild();
  const common = {
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    logLevel: 'silent',
    absWorkingDir: assetRoot,
  };
  const [appResult, workerResult] = await Promise.all([
    esbuild.build({
      ...common,
      entryPoints: [path.join(uiDir, 'app.ts')],
      define: { 'process.env.NODE_ENV': '"production"' },
    }),
    esbuild.build({
      ...common,
      entryPoints: [path.join(uiDir, 'worker.ts')],
    }),
  ]);
  const appJs = appResult.outputFiles?.[0]?.text;
  const workerJs = workerResult.outputFiles?.[0]?.text;
  if (!appJs || !workerJs) throw new Error('本地导入预览脚本打包失败');
  return { html, css, appJs, workerJs };
}

function isLoopbackHost(hostHeader: string): boolean {
  const host = hostHeader.replace(/:\d+$/, '').toLowerCase();
  return LOOPBACK_HOSTS.has(host);
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(Buffer.byteLength(body)));
  res.end(body);
}

function sendText(
  res: http.ServerResponse,
  statusCode: number,
  contentType: string,
  body: string
): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', String(Buffer.byteLength(body)));
  res.end(body);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('请求体必须是 JSON 对象'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('请求体不是有效 JSON'));
      }
    });
    req.on('error', (error) => fail(error));
  });
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function handleRequest(
  ctx: PreviewRequestContext,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }

  const hostHeader = String(req.headers.host || '');
  if (!isLoopbackHost(hostHeader)) {
    sendJson(res, 403, { ok: false, message: '只接受本机回环地址访问' });
    return;
  }

  const method = req.method || 'GET';
  const requestOrigin = `http://${hostHeader}`;
  if (method !== 'GET' && method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin && origin !== requestOrigin) {
      sendJson(res, 403, { ok: false, message: '拒绝跨源请求' });
      return;
    }
  }

  const url = new URL(req.url || '/', requestOrigin);
  const pathname = url.pathname;

  if (method === 'GET' || method === 'HEAD') {
    if (pathname === '/' || pathname === '/index.html') {
      sendText(res, 200, 'text/html; charset=utf-8', ctx.assets.html);
      return;
    }
    if (pathname === '/assets/app.js') {
      sendText(res, 200, 'text/javascript; charset=utf-8', ctx.assets.appJs);
      return;
    }
    if (pathname === '/assets/worker.js') {
      sendText(res, 200, 'text/javascript; charset=utf-8', ctx.assets.workerJs);
      return;
    }
    if (pathname === '/assets/styles.css') {
      sendText(res, 200, 'text/css; charset=utf-8', ctx.assets.css);
      return;
    }
    if (pathname === '/favicon.ico') {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (pathname === '/api/state') {
      sendJson(res, 200, { ok: true, state: getPreviewState(ctx.rootDir) });
      return;
    }
    if (pathname === '/api/config-files') {
      sendJson(res, 200, { ok: true, ...getConfigFiles(ctx.rootDir) });
      return;
    }
    sendJson(res, 404, { ok: false, message: '未找到' });
    return;
  }

  if (method === 'POST') {
    if (pathname === '/api/backup') {
      const backup = createPreviewBackup(ctx.rootDir, 'manual');
      log.info('已备份当前配置', { backup: backup.id });
      sendJson(res, 200, {
        ok: true,
        backup,
        state: getPreviewState(ctx.rootDir),
      });
      return;
    }
    if (pathname === '/api/apply') {
      const body = await readJsonBody(req);
      if (!body || typeof body.yaml !== 'string') {
        sendJson(res, 400, { ok: false, issues: [{ path: '$', message: '缺少 yaml 字段' }] });
        return;
      }
      const meta: ApplyMeta = {};
      if (body.input && typeof body.input === 'object') {
        const input = body.input as Record<string, unknown>;
        if (typeof input.file === 'string' && typeof input.sha256 === 'string') {
          meta.input = {
            file: input.file,
            sha256: input.sha256,
            bytes: typeof input.bytes === 'number' ? input.bytes : 0,
          };
        }
      }
      if (body.counts && typeof body.counts === 'object') {
        const counts = body.counts as Record<string, unknown>;
        meta.counts = {
          valid: typeof counts.valid === 'number' ? counts.valid : 0,
          skipped: typeof counts.skipped === 'number' ? counts.skipped : 0,
          truncated: typeof counts.truncated === 'number' ? counts.truncated : 0,
        };
      }
      if (Array.isArray(body.diagnostics)) {
        meta.diagnostics = body.diagnostics
          .filter((item): item is { code: string; message: string; path?: string } =>
            Boolean(
              item &&
              typeof item === 'object' &&
              typeof (item as Record<string, unknown>).code === 'string' &&
              typeof (item as Record<string, unknown>).message === 'string'
            )
          )
          .map((item) => ({
            code: item.code,
            message: item.message,
            ...(typeof item.path === 'string' ? { path: item.path } : {}),
          }));
      }
      const outcome = applyPreviewYaml(ctx.rootDir, body.yaml, meta);
      if (!outcome.ok) {
        sendJson(res, 422, { ...outcome, state: getPreviewState(ctx.rootDir) });
        return;
      }
      log.info('已应用导出配置', {
        changed: outcome.changedFiles.length,
        initialized: outcome.configInitialized,
        backup: outcome.backupId,
      });
      sendJson(res, 200, { ...outcome, state: getPreviewState(ctx.rootDir) });
      return;
    }
    if (pathname === '/api/undo') {
      const body = await readJsonBody(req);
      const backupId = body && typeof body.backupId === 'string' ? body.backupId : undefined;
      const outcome = undoPreviewBackup(ctx.rootDir, backupId);
      if (!outcome.ok) {
        sendJson(res, 409, outcome);
        return;
      }
      log.info('已撤销备份', { backup: outcome.backupId });
      sendJson(res, 200, outcome);
      return;
    }
    sendJson(res, 404, { ok: false, message: '未找到' });
    return;
  }

  sendJson(res, 405, { ok: false, message: '不支持的请求方法' });
}

function startPreviewServer(options: PreviewServerOptions): Promise<StartedPreviewServer> {
  const rootDir = path.resolve(options.rootDir);
  const assetRoot = path.resolve(options.assetRoot ?? DEFAULT_ASSET_ROOT);
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host.replace(/^\[|\]$/g, ''))) {
    return Promise.reject(new Error(`本地导入预览只允许监听回环地址，拒绝：${host}`));
  }

  return buildPreviewAssets(assetRoot).then(
    (assets) =>
      new Promise<StartedPreviewServer>((resolve, reject) => {
        const server = http.createServer((req, res) => {
          handleRequest({ rootDir, assets }, req, res).catch((error) => {
            log.error('请求处理失败', { message: getErrorMessage(error) });
            if (isVerbose() && error instanceof Error && error.stack) console.error(error.stack);
            if (!res.headersSent) {
              sendJson(res, 500, { ok: false, message: '本地服务处理请求失败' });
            } else {
              res.end();
            }
          });
        });

        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address();
          const port = address && typeof address === 'object' ? address.port : 0;
          const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
          const url = `http://${urlHost}:${port}/`;
          log.info('本地书签导入预览已启动', { url });
          resolve({
            server,
            host,
            port,
            url,
            close: () =>
              new Promise<void>((closeResolve) => {
                server.close(() => closeResolve());
                if (typeof server.closeAllConnections === 'function') {
                  server.closeAllConnections();
                }
              }),
          });
        };

        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(options.port ?? 0, host);
      })
  );
}

export { DEFAULT_ASSET_ROOT, buildPreviewAssets, startPreviewServer };
export type { PreviewAssets, PreviewServerOptions, StartedPreviewServer };
