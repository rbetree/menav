#!/usr/bin/env node
// 工作流预检（原生 Node、零依赖）：在 npm ci 之前判断是否有书签输入并写出结果文件。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { scanBookmarkInput, sha256Buffer } = require('../src/lib/bookmarks/input-scan.cjs');
const {
  RESULT_SCHEMA_VERSION,
  DEFAULT_RESULT_FILE,
  removeResultFile,
  writeResultFile,
} = require('../src/lib/bookmarks/result.cjs');

function getHead(rootDir) {
  try {
    const output = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^[0-9a-f]{40}$/i.test(output) ? output.toLowerCase() : null;
  } catch {
    return null;
  }
}

function writeGithubOutput(pairs) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;
  const lines = Object.entries(pairs)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  fs.appendFileSync(outputFile, `${lines}\n`, 'utf8');
}

function main() {
  const rootDir = process.cwd();
  const resultFileRel = process.env.MENAV_BOOKMARK_RESULT_FILE || DEFAULT_RESULT_FILE;
  removeResultFile(rootDir, resultFileRel);

  const result = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    status: 'pending',
    baseCommit: getHead(rootDir),
    input: null,
    counts: { valid: 0, skipped: 0, truncated: 0 },
    outputs: { bookmarksYml: null, siteYml: null },
    changedFiles: [],
    configInitialized: false,
    diagnostics: [],
  };

  const scan = scanBookmarkInput(rootDir);
  if (scan.status === 'none') {
    result.status = 'skipped';
    result.diagnostics.push({
      code: 'no_input',
      message: 'bookmarks/ 下没有 HTML 书签文件，跳过导入',
    });
    writeResultFile(rootDir, resultFileRel, result);
    writeGithubOutput({ found: 'false', status: 'skipped' });
    console.log('[import-bookmarks] 未找到书签 HTML 文件，跳过导入');
    return 0;
  }

  if (scan.status === 'error') {
    result.status = 'failed';
    for (const diagnostic of scan.diagnostics || []) {
      result.diagnostics.push({
        code: diagnostic.code,
        message: diagnostic.message,
        ...(diagnostic.path ? { path: diagnostic.path } : {}),
      });
    }
    writeResultFile(rootDir, resultFileRel, result);
    writeGithubOutput({ found: 'false', status: 'failed' });
    for (const diagnostic of result.diagnostics) {
      console.error(`[import-bookmarks] ERROR: ${diagnostic.message}`);
    }
    return 1;
  }

  const inputAbs = path.resolve(rootDir, ...scan.file.split('/'));
  const buffer = fs.readFileSync(inputAbs);
  result.input = { file: scan.file, sha256: sha256Buffer(buffer), bytes: buffer.length };
  writeResultFile(rootDir, resultFileRel, result);
  writeGithubOutput({ found: 'true', status: 'found', input_file: scan.file });
  console.log(`[import-bookmarks] 发现书签文件：${scan.file}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(
    `[import-bookmarks] ERROR: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
}
