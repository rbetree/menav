// 书签输入扫描（纯 Node、零依赖）：CLI 与工作流预检共用同一份匹配规则。
// 预检在 npm ci 之前运行，因此不能依赖 TS 加载器或 node_modules。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_BOOKMARKS_DIR = 'bookmarks';
const HTML_EXTENSION = '.html';

function isHtmlFileName(name) {
  return path.extname(name).toLowerCase() === HTML_EXTENSION;
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function scanError(diagnostics) {
  const priority = [
    'bookmarks_dir_unreadable',
    'symlink_not_supported',
    'not_regular_file',
    'nested_candidates',
    'multiple_files',
  ];
  const primary =
    priority.map((code) => diagnostics.find((item) => item.code === code)).find(Boolean) ||
    diagnostics[0];
  return {
    status: 'error',
    code: primary.code,
    message: primary.message,
    files: diagnostics.filter((item) => item.file).map((item) => item.file),
    diagnostics,
  };
}

function scanBookmarkInput(rootDir) {
  const baseDir = path.resolve(rootDir || process.cwd());
  const bookmarksDir = path.join(baseDir, DEFAULT_BOOKMARKS_DIR);
  const rel = (absPath) => toPosix(path.relative(baseDir, absPath));

  let dirStat;
  try {
    dirStat = fs.lstatSync(bookmarksDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'none' };
    const message = `无法读取 bookmarks 目录：${DEFAULT_BOOKMARKS_DIR}`;
    return scanError([{ code: 'bookmarks_dir_unreadable', message, path: DEFAULT_BOOKMARKS_DIR }]);
  }

  if (dirStat.isSymbolicLink()) {
    const message = `bookmarks 目录是符号链接，暂不支持：${DEFAULT_BOOKMARKS_DIR}`;
    return scanError([
      { code: 'symlink_not_supported', message, path: DEFAULT_BOOKMARKS_DIR, file: null },
    ]);
  }
  if (!dirStat.isDirectory()) {
    const message = `bookmarks 路径不是目录：${DEFAULT_BOOKMARKS_DIR}`;
    return scanError([
      { code: 'bookmarks_dir_not_directory', message, path: DEFAULT_BOOKMARKS_DIR },
    ]);
  }

  const diagnostics = [];
  const topLevelFiles = [];
  const nestedFiles = [];

  function walk(currentDir, depth) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      const dirRel = rel(currentDir);
      diagnostics.push({
        code: 'bookmarks_dir_unreadable',
        message: `无法读取目录：${dirRel}`,
        path: dirRel,
      });
      return;
    }

    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const entryAbs = path.join(currentDir, entry.name);
      const entryRel = rel(entryAbs);
      let stat;
      try {
        stat = fs.lstatSync(entryAbs);
      } catch {
        diagnostics.push({
          code: 'bookmarks_dir_unreadable',
          message: `无法读取条目：${entryRel}`,
          path: entryRel,
        });
        continue;
      }

      if (stat.isSymbolicLink()) {
        diagnostics.push({
          code: 'symlink_not_supported',
          message: `bookmarks 中存在符号链接，暂不支持：${entryRel}`,
          path: entryRel,
        });
        continue;
      }
      if (stat.isDirectory()) {
        walk(entryAbs, depth + 1);
        continue;
      }
      if (!isHtmlFileName(entry.name)) continue;
      if (!stat.isFile()) {
        diagnostics.push({
          code: 'not_regular_file',
          message: `书签候选不是普通文件：${entryRel}`,
          path: entryRel,
        });
        continue;
      }
      if (depth === 0) topLevelFiles.push(entryRel);
      else nestedFiles.push(entryRel);
    }
  }

  walk(bookmarksDir, 0);

  for (const file of nestedFiles) {
    diagnostics.push({
      code: 'nested_candidates',
      message: `bookmarks 子目录中发现书签 HTML，暂不支持：${file}`,
      path: file,
      file,
    });
  }
  if (topLevelFiles.length > 1) {
    diagnostics.push({
      code: 'multiple_files',
      message: `bookmarks 下存在多份书签 HTML，暂不支持合并，请只保留一份：${topLevelFiles.join(', ')}`,
      path: topLevelFiles.join(', '),
      file: null,
      files: topLevelFiles,
    });
  }

  if (diagnostics.length > 0) return scanError(diagnostics);
  if (topLevelFiles.length === 0) return { status: 'none' };
  return { status: 'found', file: topLevelFiles[0], files: topLevelFiles };
}

module.exports = {
  DEFAULT_BOOKMARKS_DIR,
  isHtmlFileName,
  sha256Buffer,
  sha256File,
  scanBookmarkInput,
  toPosix,
};
