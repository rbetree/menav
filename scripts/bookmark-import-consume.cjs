#!/usr/bin/env node
// 工作流消费步骤（原生 Node、零依赖）：校验本次导入结果与工作区基线，只移除已处理输入并提交允许的变更。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  DEFAULT_RESULT_FILE,
  readResultFile,
  validateResultForConsume,
} = require('../src/lib/bookmarks/result.cjs');

const COMMIT_MESSAGE = 'chore(bookmarks): 导入书签并写回用户配置';

function runGit(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runGitStatus(rootDir, args) {
  return spawnSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function sanitize(text, secrets) {
  let output = String(text || '');
  for (const secret of secrets) {
    if (!secret) continue;
    output = output.split(secret).join('***');
  }
  return output;
}

function writeGithubOutput(pairs) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;
  const lines = Object.entries(pairs)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  fs.appendFileSync(outputFile, `${lines}\n`, 'utf8');
}

function parseStatusPaths(rawOutput) {
  const tokens = rawOutput.split('\0').filter((token) => token !== '');
  const paths = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    paths.push(token.slice(3));
    if (status.includes('R') || status.includes('C')) {
      index += 1;
    }
  }
  return paths;
}

function main() {
  const rootDir = process.cwd();
  const resultFileRel = (process.env.MENAV_BOOKMARK_RESULT_FILE || DEFAULT_RESULT_FILE).replace(
    /\\/g,
    '/'
  );
  const token = process.env.GITHUB_TOKEN || '';
  const repository = process.env.GITHUB_REPOSITORY || '';
  const pushUrl =
    process.env.MENAV_PUSH_URL ||
    (token && repository ? `https://x-access-token:${token}@github.com/${repository}.git` : '');
  const secrets = [pushUrl, token];

  const fail = (message) => {
    console.error(`[import-bookmarks] ERROR: ${sanitize(message, secrets)}`);
    return 1;
  };

  try {
    let branch = process.env.GITHUB_REF_NAME || '';
    if (!branch) {
      const branchResult = runGitStatus(rootDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (branchResult.status === 0) branch = branchResult.stdout.trim();
    }
    if (!branch) return fail('无法确定目标分支');
    if (!pushUrl) return fail('缺少推送地址（GITHUB_TOKEN/GITHUB_REPOSITORY 或 MENAV_PUSH_URL）');

    const head = runGit(rootDir, ['rev-parse', 'HEAD']).trim();
    const result = readResultFile(rootDir, resultFileRel);
    const validation = validateResultForConsume({ rootDir, result, headCommit: head });
    if (!validation.ok) {
      return fail(`导入结果校验失败：${validation.errors.join('；')}`);
    }
    const inputFile = validation.inputFile;
    const changedFiles = validation.changedFiles;

    const statusResult = runGitStatus(rootDir, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    ]);
    if (statusResult.status !== 0) {
      return fail(`读取工作区状态失败：${statusResult.stderr || statusResult.stdout}`);
    }
    const allowedPaths = new Set([inputFile, ...changedFiles, resultFileRel]);
    const unexpected = parseStatusPaths(statusResult.stdout || '').filter(
      (filePath) => !allowedPaths.has(filePath)
    );
    if (unexpected.length > 0) {
      return fail(`工作区存在未预期的变更：${unexpected.join(', ')}`);
    }

    let remoteHead;
    try {
      runGit(rootDir, ['fetch', '--no-tags', pushUrl, `refs/heads/${branch}`]);
      remoteHead = runGit(rootDir, ['rev-parse', 'FETCH_HEAD']).trim();
    } catch (error) {
      return fail(`获取远端分支失败：${error.stderr || error.message}`);
    }
    if (remoteHead !== head) {
      return fail(`分支 ${branch} 已前移（本地 ${head}，远端 ${remoteHead}），停止导入提交`);
    }

    fs.rmSync(path.resolve(rootDir, inputFile));

    const trackedResult = runGitStatus(rootDir, ['ls-files', '--error-unmatch', '--', inputFile]);
    if (trackedResult.status === 0) {
      runGit(rootDir, ['add', '-A', '--', inputFile]);
    }
    if (changedFiles.length > 0) {
      runGit(rootDir, ['add', '--', ...changedFiles]);
    }

    const stagedDiff = runGitStatus(rootDir, ['diff', '--cached', '--quiet']);
    if (stagedDiff.status === 0) {
      writeGithubOutput({ output_sha: head, committed: 'false' });
      console.log(`[import-bookmarks] 没有需要提交的变更，输出提交 ${head}`);
      return 0;
    }
    if (stagedDiff.status !== 1) {
      return fail(`检查暂存区失败：${stagedDiff.stderr || stagedDiff.stdout}`);
    }

    runGit(rootDir, [
      '-c',
      'user.name=github-actions[bot]',
      '-c',
      'user.email=action@github.com',
      'commit',
      '-m',
      COMMIT_MESSAGE,
    ]);
    const commitSha = runGit(rootDir, ['rev-parse', 'HEAD']).trim();

    try {
      runGit(rootDir, ['push', pushUrl, `HEAD:refs/heads/${branch}`]);
    } catch (error) {
      return fail(`推送失败：${error.stderr || error.message}`);
    }

    writeGithubOutput({ output_sha: commitSha, committed: 'true' });
    console.log(`[import-bookmarks] 已提交并推送 ${commitSha}`);
    return 0;
  } catch (error) {
    return fail(
      error && error.stderr ? error.stderr : error && error.message ? error.message : String(error)
    );
  }
}

process.exitCode = main();
