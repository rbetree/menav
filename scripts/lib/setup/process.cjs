'use strict';

const { spawn, spawnSync } = require('node:child_process');

function npmInvocation(args) {
  if (process.platform === 'win32') {
    // Windows 上 npm 是 .cmd，直接 spawn 会 ENOENT；经 cmd.exe 调用且参数固定，不拼接用户输入
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm', ...args] };
  }
  return { command: 'npm', args };
}

function normalizeSyncResult(result) {
  const errorCode = result.error && result.error.code ? String(result.error.code) : null;
  const timedOut = errorCode === 'ETIMEDOUT' || Boolean(result.error && result.error.killed);
  return {
    status: Number.isFinite(result.status) ? result.status : null,
    signal: result.signal || null,
    stdout: result.stdout ? String(result.stdout) : '',
    stderr: result.stderr ? String(result.stderr) : '',
    errorCode,
    errorMessage: result.error && result.error.message ? String(result.error.message) : null,
    timedOut,
  };
}

function runProcessSync(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeoutMs || undefined,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  return normalizeSyncResult(result);
}

function runStreaming(command, args, options = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer = null;

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(payload);
    };

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // 进程可能已退出
        }
      }, options.timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (options.onOutput) options.onOutput(String(chunk), false);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (options.onOutput) options.onOutput(String(chunk), true);
      });
    }

    child.on('error', (error) => {
      finish({
        code: null,
        signal: null,
        timedOut,
        errorCode: error && error.code ? String(error.code) : null,
        errorMessage: error && error.message ? String(error.message) : String(error),
      });
    });

    child.on('close', (code, signal) => {
      finish({
        code: Number.isFinite(code) ? code : null,
        signal: signal || null,
        timedOut,
        errorCode: null,
        errorMessage: null,
      });
    });
  });
}

module.exports = { npmInvocation, runProcessSync, runStreaming };
