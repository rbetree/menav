const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  DEFAULT_PROTECTION_PATH,
  computeProtectedDigest,
  createBackup,
  isProtectedPath,
  loadProtectionManifest,
  matchGlob,
  rehearseSync,
  restoreLastGood,
} = require('../scripts/sync-rehearsal.ts');

const {
  createRehearsalFixture,
  commitUpstreamChanges,
  commitPrivateChanges,
  originMainSha,
  listBranches,
  readFile,
  writeFile,
  git,
  gitStatus,
  templatePath,
} = require('./helpers/sync-rehearsal-fixture.ts');

function stepByName(
  report: { verification: { steps: Array<Record<string, unknown>> } },
  name: string
) {
  return report.verification.steps.find((step) => step.name === name);
}

test('保护范围：显式列出配置、内容、图标、public 自有资源和工作流，并区分生成资产', () => {
  const manifest = loadProtectionManifest();
  assert.equal(DEFAULT_PROTECTION_PATH, templatePath);

  for (const pattern of [
    'config/user/**',
    'content/**',
    'assets/**',
    'public/**',
    '.github/workflows/sync.yml',
  ]) {
    assert.ok(manifest.protected.includes(pattern), `protected 应包含 ${pattern}`);
  }
  for (const pattern of [
    'public/assets/**',
    'public/script.js',
    'public/search-index.json',
    'public/favicon.ico',
    'dist/**',
  ]) {
    assert.ok(manifest.generated.includes(pattern), `generated 应包含 ${pattern}`);
  }

  assert.equal(isProtectedPath(manifest, 'config/user/site.yml'), true);
  assert.equal(isProtectedPath(manifest, 'content/about.md'), true);
  assert.equal(isProtectedPath(manifest, 'assets/icons/local.svg'), true);
  assert.equal(isProtectedPath(manifest, 'public/custom/note.txt'), true);
  assert.equal(isProtectedPath(manifest, '.github/workflows/sync.yml'), true);
  assert.equal(isProtectedPath(manifest, 'public/assets/style.css'), false);
  assert.equal(isProtectedPath(manifest, 'public/script.js'), false);
  assert.equal(isProtectedPath(manifest, 'public/favicon.ico'), false);
  assert.equal(isProtectedPath(manifest, 'README.md'), false);
  assert.equal(isProtectedPath(manifest, '.github/workflows/deploy.yml'), false);

  assert.equal(matchGlob('config/user/**/*.yml', 'config/user/site.yml'), true);
  assert.equal(matchGlob('config/user/**/*.yml', 'config/user/pages/bookmarks.yml'), true);
  assert.equal(matchGlob('config/user/**/*.yml', 'config/user/pages/bookmarks.yaml'), false);

  assert.equal(manifest.verification.build.command, 'npm run build');
  assert.equal(manifest.verification.bookmarks.html, 'dist/index.html');
  assert.equal(manifest.verification.search.index, 'dist/search-index.json');
});

test('内容摘要：生成资产不计入，受保护内容和新增本地资源计入', () => {
  const fixture = createRehearsalFixture();
  try {
    const manifest = fixture.manifest;
    const before = computeProtectedDigest(fixture.privateDir, manifest);
    assert.ok(before.files.some((file: { path: string }) => file.path === 'config/user/site.yml'));
    assert.ok(before.files.some((file: { path: string }) => file.path === 'content/about.md'));
    assert.ok(
      before.files.some((file: { path: string }) => file.path === 'public/custom/note.txt')
    );
    assert.equal(
      before.files.some(
        (file: { path: string }) =>
          file.path.startsWith('public/assets/') || file.path === 'public/script.js'
      ),
      false
    );

    writeFile(fixture.privateDir, 'public/script.js', 'generated changed\n');
    writeFile(fixture.privateDir, 'public/favicon.ico', 'generated icon\n');
    const afterGenerated = computeProtectedDigest(fixture.privateDir, manifest);
    assert.equal(afterGenerated.digest, before.digest);

    writeFile(fixture.privateDir, 'public/custom/new-icon.svg', '<svg>new</svg>\n');
    const afterNew = computeProtectedDigest(fixture.privateDir, manifest);
    assert.notEqual(afterNew.digest, before.digest);
    assert.ok(
      afterNew.files.some((file: { path: string }) => file.path === 'public/custom/new-icon.svg')
    );
  } finally {
    fixture.cleanup();
  }
});

test('无冲突升级：临时分支合并、验证构建与搜索、以验证提交发布并记录回退信息', () => {
  const fixture = createRehearsalFixture();
  try {
    const preDigest = computeProtectedDigest(fixture.privateDir, fixture.manifest);
    const upstreamCommit = commitUpstreamChanges(
      fixture,
      {
        'README.md': '# 虚构公开仓库\n\n上游更新说明。\n',
        'assets/styles/base.css': 'body { color: #222; }\n',
        'config/_default/pages/extra.yml': 'title: 新页面\n',
      },
      'feat: 上游新增页面并调整样式'
    );
    const backupDir = path.join(fixture.root, 'backup-no-conflict');
    const report = rehearseSync({
      repoDir: fixture.privateDir,
      upstream: fixture.upstreamDir,
      backupDir,
      protection: fixture.manifest,
      publish: 'origin',
    });

    assert.equal(report.status, 'verified');
    assert.equal(report.verifiedCommit, originMainSha(fixture));
    assert.equal(git(fixture.privateDir, ['rev-parse', 'HEAD']), report.verifiedCommit);
    assert.equal(report.publish.published, true);
    assert.equal(report.publish.commit, report.verifiedCommit);
    assert.equal(report.merge.protectedPreserved, true);
    assert.deepEqual(report.merge.violations, []);
    assert.ok(report.merge.updatedByUpstream.includes('assets/styles/base.css'));
    assert.equal(readFile(fixture.privateDir, 'assets/styles/base.css'), 'body { color: #222; }\n');
    assert.equal(readFile(fixture.privateDir, 'content/about.md'), '# 关于\n\n用户原始内容\n');
    assert.equal(readFile(fixture.privateDir, 'public/custom/note.txt'), '个人 public 资源\n');
    assert.equal(report.preUpgrade.commit, fixture.privateCommit);
    assert.equal(report.preUpgrade.upstreamCommit, upstreamCommit);
    assert.equal(report.preUpgrade.protectedDigest, preDigest.digest);
    assert.equal(report.backup.outsideRepo, true);
    assert.equal(report.backup.fileCount, preDigest.files.length);
    assert.ok(report.diff.upstreamPreview.files.includes('README.md'));
    assert.ok(report.diff.upstreamPreview.files.includes('assets/styles/base.css'));
    assert.ok(report.diff.files.includes('README.md'));

    assert.deepEqual(
      report.verification.steps.map((step: { name: string }) => step.name),
      ['diff', 'config', 'build', 'bookmarks', 'search']
    );
    assert.equal(report.verification.ok, true);
    const buildStep = stepByName(report, 'build');
    assert.equal(buildStep.ok, true);
    assert.ok(String(buildStep.outputTail).includes('fake build ok: 2 sites'));
    const bookmarksStep = stepByName(report, 'bookmarks');
    assert.equal(bookmarksStep.ok, true);
    const searchStep = stepByName(report, 'search');
    assert.equal(searchStep.ok, true);
    assert.ok(String(searchStep.detail).includes('索引 2 条'));

    assert.equal(report.rollback.performed, false);
    assert.equal(report.rollback.toCommit, fixture.privateCommit);
    assert.ok(String(report.rollback.command).includes(fixture.privateCommit));
    assert.equal(report.rollback.backupDir, backupDir);
    assert.equal(fs.existsSync(path.join(backupDir, 'report.json')), true);
    const savedManifest = JSON.parse(
      fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8')
    );
    assert.equal(savedManifest.preUpgrade.protectedDigest, preDigest.digest);
    assert.equal(git(fixture.privateDir, ['status', '--porcelain']), '');
    assert.deepEqual(listBranches(fixture.privateDir), ['main']);
  } finally {
    fixture.cleanup();
  }
});

test('用户修改同一文件冲突：停止合并、保留现场与用户内容且不发布', () => {
  const fixture = createRehearsalFixture();
  try {
    const userContent = '# 关于\n\n用户修改后的内容\n';
    const userCommit = commitPrivateChanges(
      fixture,
      { 'content/about.md': userContent },
      'docs: 用户修改关于页'
    );
    git(fixture.privateDir, ['push', 'origin', 'main']);
    const preDigest = computeProtectedDigest(fixture.privateDir, fixture.manifest);
    commitUpstreamChanges(
      fixture,
      { 'content/about.md': '# 关于\n\n上游模板内容\n' },
      'docs: 上游修改关于页'
    );
    const backupDir = path.join(fixture.root, 'backup-conflict');
    const report = rehearseSync({
      repoDir: fixture.privateDir,
      upstream: fixture.upstreamDir,
      backupDir,
      protection: fixture.manifest,
      publish: 'origin',
    });

    assert.equal(report.status, 'conflict');
    assert.equal(report.publish.published, false);
    assert.equal(originMainSha(fixture), userCommit);
    assert.deepEqual(report.merge.protectedConflicts, ['content/about.md']);
    assert.deepEqual(report.merge.conflicts, ['content/about.md']);
    assert.equal(report.merge.mergeInProgress, true);
    assert.equal(report.merge.merged, false);

    // 保留冲突现场：MERGE_HEAD 与冲突标记都在，等待人工处理
    assert.equal(
      gitStatus(fixture.privateDir, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD']),
      0
    );
    const conflicted = readFile(fixture.privateDir, 'content/about.md');
    assert.ok(conflicted.includes('用户修改后的内容'));
    assert.ok(conflicted.includes('上游模板内容'));
    assert.ok(conflicted.includes('<<<<<<<'));

    // 用户原内容在仓库外备份中完整保存，摘要与升级前一致
    assert.equal(
      fs.readFileSync(path.join(backupDir, 'files', 'content', 'about.md'), 'utf8'),
      userContent
    );
    const backupManifest = JSON.parse(
      fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8')
    );
    assert.equal(backupManifest.preUpgrade.protectedDigest, preDigest.digest);
    assert.equal(report.rollback.performed, false);
    assert.equal(report.rollback.toCommit, userCommit);
    const savedReport = JSON.parse(fs.readFileSync(path.join(backupDir, 'report.json'), 'utf8'));
    assert.equal(savedReport.status, 'conflict');
    assert.ok(report.tempBranch.startsWith('sync-rehearsal/'));
  } finally {
    fixture.cleanup();
  }
});

test('新增本地资源：用户新增的受保护资源在升级后保留并计入摘要与备份', () => {
  const fixture = createRehearsalFixture();
  try {
    const localCommit = commitPrivateChanges(
      fixture,
      {
        'public/custom/logo.svg': '<svg>logo</svg>\n',
        'assets/icons/new-icon.png': 'binary-like-icon\n',
      },
      'feat: 新增本地图标与资源'
    );
    git(fixture.privateDir, ['push', 'origin', 'main']);
    const preDigest = computeProtectedDigest(fixture.privateDir, fixture.manifest);
    assert.ok(
      preDigest.files.some((file: { path: string }) => file.path === 'public/custom/logo.svg')
    );
    assert.ok(
      preDigest.files.some((file: { path: string }) => file.path === 'assets/icons/new-icon.png')
    );

    commitUpstreamChanges(
      fixture,
      { 'README.md': '# 虚构公开仓库\n\n上游更新。\n' },
      'docs: 上游更新说明'
    );
    const backupDir = path.join(fixture.root, 'backup-local');
    const report = rehearseSync({
      repoDir: fixture.privateDir,
      upstream: fixture.upstreamDir,
      backupDir,
      protection: fixture.manifest,
      publish: 'origin',
    });

    assert.equal(report.status, 'verified');
    assert.equal(report.publish.published, true);
    assert.equal(report.preUpgrade.commit, localCommit);
    assert.equal(readFile(fixture.privateDir, 'public/custom/logo.svg'), '<svg>logo</svg>\n');
    assert.equal(readFile(fixture.privateDir, 'assets/icons/new-icon.png'), 'binary-like-icon\n');
    assert.equal(
      fs.existsSync(path.join(backupDir, 'files', 'public', 'custom', 'logo.svg')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(backupDir, 'files', 'assets', 'icons', 'new-icon.png')),
      true
    );
    const afterDigest = computeProtectedDigest(fixture.privateDir, fixture.manifest);
    assert.ok(
      afterDigest.files.some((file: { path: string }) => file.path === 'public/custom/logo.svg')
    );
    assert.ok(
      afterDigest.files.some((file: { path: string }) => file.path === 'assets/icons/new-icon.png')
    );
    assert.equal(report.merge.protectedPreserved, true);
  } finally {
    fixture.cleanup();
  }
});

test('失败后重试：验证失败不发布并回滚上次可用版本，重试通过后发布', () => {
  const fixture = createRehearsalFixture();
  try {
    commitUpstreamChanges(
      fixture,
      {
        'README.md': '# 虚构公开仓库\n\n上游更新。\n',
        'assets/styles/base.css': 'body { color: #333; }\n',
      },
      'feat: 上游更新'
    );
    const preDigest = computeProtectedDigest(fixture.privateDir, fixture.manifest);
    const failed = rehearseSync({
      repoDir: fixture.privateDir,
      upstream: fixture.upstreamDir,
      backupDir: path.join(fixture.root, 'backup-fail'),
      protection: fixture.manifest,
      publish: 'origin',
      env: { MENAV_REHEARSAL_FAKE_BUILD_FAIL: '1' },
    });

    assert.equal(failed.status, 'verification-failed');
    assert.equal(failed.verifiedCommit, null);
    assert.equal(failed.publish.published, false);
    assert.equal(originMainSha(fixture), fixture.privateCommit);
    assert.equal(git(fixture.privateDir, ['rev-parse', 'HEAD']), fixture.privateCommit);
    assert.equal(git(fixture.privateDir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
    assert.deepEqual(listBranches(fixture.privateDir), ['main']);
    const buildStep = stepByName(failed, 'build');
    assert.equal(buildStep.ok, false);
    assert.equal(buildStep.exitCode, 1);
    assert.equal(stepByName(failed, 'bookmarks').skipped, true);
    assert.equal(stepByName(failed, 'search').skipped, true);
    assert.equal(failed.rollback.performed, true);
    assert.equal(failed.rollback.toCommit, fixture.privateCommit);
    assert.equal(failed.rollback.digestMatchesPreUpgrade, true);
    assert.equal(failed.rollback.digestAfter, preDigest.digest);
    assert.equal(git(fixture.privateDir, ['status', '--porcelain']), '');
    assert.equal(readFile(fixture.privateDir, 'assets/styles/base.css'), 'body { color: #111; }\n');

    const retried = rehearseSync({
      repoDir: fixture.privateDir,
      upstream: fixture.upstreamDir,
      backupDir: path.join(fixture.root, 'backup-retry'),
      protection: fixture.manifest,
      publish: 'origin',
    });
    assert.equal(retried.status, 'verified');
    assert.equal(retried.publish.published, true);
    assert.equal(originMainSha(fixture), retried.verifiedCommit);
    assert.equal(git(fixture.privateDir, ['rev-parse', 'HEAD']), retried.verifiedCommit);
    assert.equal(retried.verification.ok, true);
    assert.equal(retried.rollback.performed, false);
    assert.equal(retried.rollback.toCommit, fixture.privateCommit);
    assert.equal(readFile(fixture.privateDir, 'assets/styles/base.css'), 'body { color: #333; }\n');
  } finally {
    fixture.cleanup();
  }
});

test('回到上次可用版本：restoreLastGood 恢复升级前提交与受保护内容摘要', () => {
  const fixture = createRehearsalFixture();
  try {
    const preDigest = computeProtectedDigest(fixture.privateDir, fixture.manifest);
    commitUpstreamChanges(
      fixture,
      { 'README.md': '# 虚构公开仓库\n\n上游更新。\n' },
      'docs: 上游更新'
    );
    const backupDir = path.join(fixture.root, 'backup-restore');
    const report = rehearseSync({
      repoDir: fixture.privateDir,
      upstream: fixture.upstreamDir,
      backupDir,
      protection: fixture.manifest,
      publish: 'origin',
    });
    assert.equal(report.status, 'verified');
    assert.notEqual(git(fixture.privateDir, ['rev-parse', 'HEAD']), fixture.privateCommit);

    writeFile(fixture.privateDir, 'content/about.md', '被改坏的内容\n');
    fs.rmSync(path.join(fixture.privateDir, 'public', 'custom', 'note.txt'));
    const restored = restoreLastGood({
      repoDir: fixture.privateDir,
      backupDir,
      manifest: fixture.manifest,
    });

    assert.equal(restored.restoredTo, fixture.privateCommit);
    assert.equal(restored.matches, true);
    assert.equal(restored.digest, preDigest.digest);
    assert.equal(git(fixture.privateDir, ['rev-parse', 'HEAD']), fixture.privateCommit);
    assert.equal(readFile(fixture.privateDir, 'content/about.md'), '# 关于\n\n用户原始内容\n');
    assert.equal(readFile(fixture.privateDir, 'public/custom/note.txt'), '个人 public 资源\n');
    assert.equal(git(fixture.privateDir, ['status', '--porcelain']), '');
    assert.equal(originMainSha(fixture), report.verifiedCommit);
  } finally {
    fixture.cleanup();
  }
});

test('备份不进仓库：拒绝仓库内备份目录并拒绝脏工作区', () => {
  const fixture = createRehearsalFixture();
  try {
    assert.throws(
      () =>
        createBackup({
          repoDir: fixture.privateDir,
          manifest: fixture.manifest,
          backupDir: path.join(fixture.privateDir, '.backup'),
          preUpgrade: {
            commit: fixture.privateCommit,
            branch: 'main',
            upstreamCommit: fixture.privateCommit,
            protectedDigest: 'sha256:x',
            files: [],
          },
        }),
      /仓库之外/
    );
    assert.throws(
      () =>
        rehearseSync({
          repoDir: fixture.privateDir,
          upstream: fixture.upstreamDir,
          backupDir: path.join(fixture.privateDir, 'backup'),
          protection: fixture.manifest,
        }),
      /仓库之外/
    );
    assert.throws(
      () =>
        rehearseSync({
          repoDir: fixture.privateDir,
          upstream: fixture.upstreamDir,
          backupDir: path.join(fixture.root, 'backup-report-inside'),
          reportPath: path.join(fixture.privateDir, 'report.json'),
          protection: fixture.manifest,
        }),
      /报告文件必须位于仓库之外/
    );

    writeFile(fixture.privateDir, 'public/custom/dirty.txt', '未提交资源\n');
    assert.throws(
      () =>
        rehearseSync({
          repoDir: fixture.privateDir,
          upstream: fixture.upstreamDir,
          backupDir: path.join(fixture.root, 'backup-dirty'),
          protection: fixture.manifest,
        }),
      /工作区不干净/
    );
  } finally {
    fixture.cleanup();
  }
});

test('同步工作流模板：移除偏向上游与失败推送，使用并发和错峰定时', () => {
  const workflowTemplatePath = templatePath.replace(/protection\.json$/, 'sync.yml');
  const template = fs.readFileSync(workflowTemplatePath, 'utf8');
  const deployWorkflow = fs.readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'deploy.yml'),
    'utf8'
  );
  const scriptSource = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'sync-rehearsal.ts'),
    'utf8'
  );

  for (const forbidden of ['--strategy-option', '--theirs', 'git pull --rebase', 'git push']) {
    assert.equal(template.includes(forbidden), false, `模板不应包含 ${forbidden}`);
  }
  for (const forbidden of ['--strategy-option', '--theirs']) {
    assert.equal(scriptSource.includes(forbidden), false, `脚本不应包含 ${forbidden}`);
  }

  assert.ok(template.includes('concurrency:'));
  assert.ok(template.includes('cancel-in-progress: false'));
  const templateCron = template.match(/cron:\s*'([^']+)'/);
  const deployCron = deployWorkflow.match(/cron:\s*'([^']+)'/);
  assert.ok(templateCron && deployCron);
  assert.notEqual(templateCron[1], deployCron[1]);
  assert.equal(templateCron[1].split(' ')[1], '3');
  assert.equal(deployCron[1].split(' ')[1], '2');
  assert.ok(template.includes('scripts/sync-rehearsal.ts'));
  assert.ok(template.includes('--publish origin'));
  assert.ok(template.includes('runner.temp'));
  assert.ok(template.includes('--backup-dir'));
  assert.ok(template.includes('--report'));
});

test('命令行入口：成功返回 0，冲突返回 2，并写出报告', () => {
  const fixture = createRehearsalFixture();
  const fixture2 = createRehearsalFixture();
  try {
    const registerScript = path.join(__dirname, '..', 'scripts', 'register-ts.cjs');
    const scriptPath = path.join(__dirname, '..', 'scripts', 'sync-rehearsal.ts');

    const protectionFile = path.join(fixture.root, 'protection.json');
    fs.writeFileSync(protectionFile, JSON.stringify(fixture.manifest, null, 2) + '\n', 'utf8');
    commitUpstreamChanges(
      fixture,
      { 'README.md': '# 虚构公开仓库\n\n上游更新。\n' },
      'docs: 上游更新'
    );
    const reportPath = path.join(fixture.root, 'cli-report.json');
    const ok = spawnSync(
      process.execPath,
      [
        '-r',
        registerScript,
        scriptPath,
        '--repo',
        fixture.privateDir,
        '--upstream',
        fixture.upstreamDir,
        '--protection',
        protectionFile,
        '--backup-dir',
        path.join(fixture.root, 'cli-backup'),
        '--report',
        reportPath,
        '--json',
      ],
      { encoding: 'utf8' }
    );
    assert.equal(ok.status, 0, ok.stderr || ok.stdout);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.status, 'verified');
    assert.equal(report.publish.published, false);
    assert.equal(report.verifiedCommit, git(fixture.privateDir, ['rev-parse', report.tempBranch]));

    const protectionFile2 = path.join(fixture2.root, 'protection.json');
    fs.writeFileSync(protectionFile2, JSON.stringify(fixture2.manifest, null, 2) + '\n', 'utf8');
    commitPrivateChanges(
      fixture2,
      { 'content/about.md': '# 关于\n\n用户再次修改\n' },
      'docs: 用户修改'
    );
    commitUpstreamChanges(
      fixture2,
      { 'content/about.md': '# 关于\n\n上游修改\n' },
      'docs: 上游修改'
    );
    const conflict = spawnSync(
      process.execPath,
      [
        '-r',
        registerScript,
        scriptPath,
        '--repo',
        fixture2.privateDir,
        '--upstream',
        fixture2.upstreamDir,
        '--protection',
        protectionFile2,
        '--backup-dir',
        path.join(fixture2.root, 'cli-backup'),
        '--json',
      ],
      { encoding: 'utf8' }
    );
    assert.equal(conflict.status, 2, conflict.stderr || conflict.stdout);
    const conflictReport = JSON.parse(conflict.stdout);
    assert.equal(conflictReport.status, 'conflict');
    assert.deepEqual(conflictReport.merge.protectedConflicts, ['content/about.md']);
  } finally {
    fixture.cleanup();
    fixture2.cleanup();
  }
});
