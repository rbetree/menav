// 书签导入结果文件：读写与下游消费前校验（纯 Node、零依赖，工作流脚本可直接引用）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// 结果定义与本地可视化预览共用同一份 JSON，避免两处维护版本号与字段名。
const resultSchema = require('./result-schema.json');

const RESULT_SCHEMA_VERSION = resultSchema.schemaVersion;
const DEFAULT_RESULT_FILE = resultSchema.defaultResultFile;
const ALLOWED_EXISTING_CHANGED_FILES = ['config/user/pages/bookmarks.yml', 'config/user/site.yml'];
const CONTROLLED_INPUT_PATTERN = /^bookmarks\/[^/\\\0]+\.html$/i;

function isControlledInputPath(relPath) {
  if (typeof relPath !== 'string') return false;
  if (relPath.includes('\\') || relPath.startsWith('/') || relPath.includes('\0')) return false;
  return CONTROLLED_INPUT_PATTERN.test(relPath);
}

function isSafeConfigUserPath(relPath) {
  if (typeof relPath !== 'string') return false;
  if (relPath.includes('\\') || relPath.includes('\0') || relPath.startsWith('/')) return false;
  const segments = relPath.split('/');
  if (segments.length < 3 || segments[0] !== 'config' || segments[1] !== 'user') return false;
  return segments
    .slice(2)
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function resolveResultPath(rootDir, resultFileRel) {
  return path.resolve(rootDir, resultFileRel);
}

function removeResultFile(rootDir, resultFileRel) {
  try {
    fs.rmSync(resolveResultPath(rootDir, resultFileRel), { force: true });
  } catch {
    // 清理旧结果失败不影响后续流程，写入时会覆盖。
  }
}

function writeResultFile(rootDir, resultFileRel, result) {
  const absPath = resolveResultPath(rootDir, resultFileRel);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmpPath, absPath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 临时文件清理失败不覆盖原始错误。
    }
    throw error;
  }
}

function readResultFile(rootDir, resultFileRel) {
  const absPath = resolveResultPath(rootDir, resultFileRel);
  if (!fs.existsSync(absPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch {
    return null;
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// 下游只接受本次运行的成功标记：校验状态、受控路径、当前输入摘要与工作区基线。
function validateResultForConsume({ rootDir, result, headCommit }) {
  const errors = [];
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, errors: ['结果文件缺失或格式无效'], inputFile: null, changedFiles: [] };
  }
  if (result.schemaVersion !== RESULT_SCHEMA_VERSION) errors.push('结果文件版本不受支持');
  if (result.status !== 'succeeded') errors.push(`导入状态不是成功：${String(result.status)}`);

  let inputFile = null;
  const input = result.input;
  if (!input || typeof input !== 'object') {
    errors.push('结果文件缺少输入信息');
  } else if (!isControlledInputPath(input.file)) {
    errors.push('结果文件中的输入路径不受控');
  } else {
    inputFile = input.file;
    const absPath = path.resolve(rootDir, input.file);
    let stat = null;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      errors.push(`输入文件不存在：${input.file}`);
    }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isFile()) {
        errors.push(`输入文件不是普通文件：${input.file}`);
      } else {
        const actual = sha256File(absPath);
        const recorded = typeof input.sha256 === 'string' ? input.sha256.toLowerCase() : '';
        if (!/^[0-9a-f]{64}$/.test(recorded) || actual !== recorded) {
          errors.push('当前输入摘要与本次导入结果不一致');
        }
      }
    }
  }

  if (typeof result.baseCommit !== 'string' || !/^[0-9a-f]{40}$/i.test(result.baseCommit)) {
    errors.push('结果文件缺少有效的工作区基线提交');
  } else if (
    typeof headCommit === 'string' &&
    headCommit &&
    result.baseCommit.toLowerCase() !== headCommit.toLowerCase()
  ) {
    errors.push('当前工作区提交与导入基线不一致');
  }

  if (typeof result.configInitialized !== 'boolean') {
    errors.push('结果文件 configInitialized 字段无效');
  }

  const changedFiles = [];
  if (!Array.isArray(result.changedFiles)) {
    errors.push('结果文件缺少变更文件列表');
  } else {
    const seen = new Set();
    for (const rel of result.changedFiles) {
      if (typeof rel !== 'string' || !rel) {
        errors.push('变更文件路径无效');
        continue;
      }
      if (seen.has(rel)) {
        errors.push(`变更文件路径重复：${rel}`);
        continue;
      }
      seen.add(rel);
      const allowed =
        result.configInitialized === true
          ? isSafeConfigUserPath(rel)
          : ALLOWED_EXISTING_CHANGED_FILES.includes(rel);
      if (!allowed) {
        errors.push(`变更文件路径不在允许范围：${rel}`);
        continue;
      }
      try {
        const stat = fs.lstatSync(path.resolve(rootDir, rel));
        if (stat.isSymbolicLink() || !stat.isFile()) {
          errors.push(`变更文件不是普通文件：${rel}`);
          continue;
        }
      } catch {
        errors.push(`变更文件不存在：${rel}`);
        continue;
      }
      changedFiles.push(rel);
    }
  }

  if (result.outputs !== null && typeof result.outputs === 'object') {
    for (const key of ['bookmarksYml', 'siteYml']) {
      const value = result.outputs[key];
      if (value === null || value === undefined) continue;
      if (typeof value !== 'string' || !isSafeConfigUserPath(value)) {
        errors.push(`输出路径不受控：${key}`);
      }
    }
  } else {
    errors.push('结果文件缺少输出路径');
  }

  if (!Array.isArray(result.diagnostics)) errors.push('结果文件缺少诊断列表');

  if (result.counts && typeof result.counts === 'object') {
    for (const key of ['valid', 'skipped', 'truncated']) {
      if (!Number.isInteger(result.counts[key]) || result.counts[key] < 0) {
        errors.push(`结果文件计数字段无效：${key}`);
      }
    }
  } else {
    errors.push('结果文件缺少计数');
  }

  return { ok: errors.length === 0, errors, inputFile, changedFiles };
}

module.exports = {
  ALLOWED_EXISTING_CHANGED_FILES,
  DEFAULT_RESULT_FILE,
  RESULT_SCHEMA_VERSION,
  isControlledInputPath,
  isSafeConfigUserPath,
  readResultFile,
  removeResultFile,
  sha256File,
  validateResultForConsume,
  writeResultFile,
};
