'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { redactText } = require('./redact.cjs');

const STATE_SCHEMA_VERSION = 1;
const INPUT_DIRS = ['config', 'content'];

function stateDir(repoRoot) {
  return path.join(repoRoot, 'dev', 'setup');
}

function stateFilePath(repoRoot, target) {
  return path.join(stateDir(repoRoot), `${target}.json`);
}

function readState(repoRoot, target) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFilePath(repoRoot, target), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== STATE_SCHEMA_VERSION) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeState(repoRoot, target, state) {
  const dir = stateDir(repoRoot);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = stateFilePath(repoRoot, target);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function listFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  const files = [];
  const walk = (current) => {
    fs.readdirSync(current, { withFileTypes: true }).forEach((entry) => {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    });
  };
  walk(dirPath);
  return files.sort();
}

// 输入版本覆盖配置、内容、锁文件、package.json 与 git 工作树状态，用于识别同一任务与判断能否沿用上次构建
function computeInputVersion(repoRoot, gitInfo) {
  const hash = crypto.createHash('sha256');

  ['package.json', 'package-lock.json'].forEach((name) => {
    const filePath = path.join(repoRoot, name);
    hash.update(`file:${name}\n`);
    if (fs.existsSync(filePath)) hash.update(fs.readFileSync(filePath));
  });

  INPUT_DIRS.forEach((dirName) => {
    const baseDir = path.join(repoRoot, dirName);
    listFiles(baseDir).forEach((filePath) => {
      const relative = path.relative(repoRoot, filePath).split(path.sep).join('/');
      hash.update(`file:${relative}\n`);
      hash.update(fs.readFileSync(filePath));
    });
  });

  if (gitInfo && gitInfo.available) {
    hash.update(`git:head:${gitInfo.commit || ''}\n`);
    hash.update(`git:dirty:${gitInfo.dirty ? '1' : '0'}\n`);
  }

  return hash.digest('hex').slice(0, 12);
}

function computeOperationId(identity) {
  const payload = {
    target: identity.target,
    repository: identity.repository || null,
    branch: identity.branch || null,
    account: identity.account || null,
    projectId: identity.projectId || null,
    inputVersion: identity.inputVersion || null,
  };
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 12);
  return `${identity.target}-${digest}`;
}

function createState(identity, now) {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    operationId: identity.operationId,
    target: identity.target,
    repository: identity.repository || null,
    branch: identity.branch || null,
    account: identity.account || null,
    projectId: identity.projectId || null,
    inputVersion: identity.inputVersion || null,
    steps: [],
    resources: [],
    lastVerification: { status: 'not_run', at: null },
    updatedAt: now,
  };
}

function recordStateStep(state, name, status, detail, now, env) {
  const entry = { name, status, at: now };
  if (detail) entry.detail = redactText(detail, env);
  const index = state.steps.findIndex((step) => step.name === name);
  if (index === -1) state.steps.push(entry);
  else state.steps[index] = entry;
  state.updatedAt = now;
  return state;
}

function recordStateResource(state, resource, now) {
  const index = state.resources.findIndex(
    (item) => item.kind === resource.kind && item.id === resource.id
  );
  const entry = { kind: resource.kind, id: resource.id, at: now };
  if (resource.detail) entry.detail = resource.detail;
  if (index === -1) state.resources.push(entry);
  else state.resources[index] = entry;
  state.updatedAt = now;
  return state;
}

module.exports = {
  STATE_SCHEMA_VERSION,
  stateDir,
  stateFilePath,
  readState,
  writeState,
  computeInputVersion,
  computeOperationId,
  createState,
  recordStateStep,
  recordStateResource,
};
