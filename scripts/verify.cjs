#!/usr/bin/env node
'use strict';

// 纯 Node 入口：只依赖 Node.js 内置模块，Playwright 仅在可用时按需加载
const { runVerify } = require('./lib/verify/run-verify.cjs');

runVerify(process.argv.slice(2))
  .then((exitCode) => {
    process.exitCode = typeof exitCode === 'number' ? exitCode : 1;
  })
  .catch((error) => {
    const message = error && error.message ? error.message : String(error);
    process.stderr.write(`[ERROR] verify: ${message}\n`);
    process.exitCode = 1;
  });
