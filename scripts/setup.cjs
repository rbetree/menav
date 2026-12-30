#!/usr/bin/env node
'use strict';

// 纯 Node 入口：新克隆尚未安装依赖时也必须能运行（不能先加载 scripts/register-ts.cjs）
const { runSetup } = require('./lib/setup/engine.cjs');

runSetup(process.argv.slice(2))
  .then((exitCode) => {
    process.exitCode = typeof exitCode === 'number' ? exitCode : 1;
  })
  .catch((error) => {
    const message = error && error.message ? error.message : String(error);
    process.stderr.write(`[ERROR] setup: ${message}\n`);
    process.exitCode = 1;
  });
