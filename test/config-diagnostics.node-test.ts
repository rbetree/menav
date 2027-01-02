const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  diagnoseConfigDirectory,
  formatConfigDiagnostic,
  getConfigDiagnosticErrors,
} = require('../src/lib/config/diagnostics.ts');

const repoRoot = path.resolve(__dirname, '..');
const registerScript = path.join(repoRoot, 'scripts', 'register-ts.cjs');
const doctorScript = path.join(repoRoot, 'scripts', 'config-doctor.ts');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'menav-config-doctor-'));
}

function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
}

function withTempConfig(files, callback) {
  const root = makeTempDir();
  writeFiles(root, files);
  const configDir = path.join(root, 'config', 'user');
  try {
    callback({ root, configDir });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function byCode(diagnostics, code) {
  return diagnostics.filter((item) => item.code === code);
}

function assertActionable(diagnostic) {
  assert.ok(diagnostic.file, '诊断应包含文件');
  assert.ok(diagnostic.field, '诊断应包含字段');
  assert.ok(diagnostic.reason, '诊断应包含原因');
  assert.ok(diagnostic.fix && diagnostic.fix.trim().length > 0, '诊断应包含最小修复片段');
  const formatted = formatConfigDiagnostic(diagnostic);
  assert.match(formatted, /文件：/);
  assert.match(formatted, /字段：/);
  assert.match(formatted, /最小修复片段：/);
}

test('配置诊断：缺少 site.yml 应给出文件、字段、原因与最小修复片段', () => {
  withTempConfig({ 'config/user/pages/common.yml': 'title: 常用\ncategories: []\n' }, (ctx) => {
    const diagnostics = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
    const missing = byCode(diagnostics, 'missing-site');
    assert.equal(missing.length, 1);
    assert.equal(missing[0].severity, 'error');
    assert.ok(missing[0].file.endsWith('/config/user/site.yml'));
    assert.equal(missing[0].field, 'site.yml');
    assert.match(missing[0].reason, /缺少 site\.yml/);
    assert.match(missing[0].fix, /title:/);
    assert.match(missing[0].fix, /navigation:/);
    assertActionable(missing[0]);
    assert.ok(getConfigDiagnosticErrors(diagnostics).length > 0);
  });
});

test('配置诊断：缺少 pages 目录与缺少页面文件应给出对应 navigation.id 与修复片段', () => {
  withTempConfig(
    {
      'config/user/site.yml': [
        'title: 测试',
        'navigation:',
        '  - name: 常用',
        '    id: common',
        '  - name: 书签',
        '    id: bookmarks',
        '',
      ].join('\n'),
    },
    (ctx) => {
      const diagnostics = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
      const missingDir = byCode(diagnostics, 'missing-pages-dir');
      assert.equal(missingDir.length, 1);
      assert.equal(missingDir[0].severity, 'error');
      assert.match(missingDir[0].fix, /pages\/common\.yml/);
      assert.match(missingDir[0].fix, /pages\/bookmarks\.yml/);
      assertActionable(missingDir[0]);

      const missingFiles = byCode(diagnostics, 'missing-page-file');
      assert.deepEqual(
        missingFiles.map((item) => item.navigationId),
        ['common', 'bookmarks']
      );
      missingFiles.forEach((item) => {
        assert.equal(item.severity, 'warning');
        assert.equal(item.field, `navigation[${item.navigationId === 'common' ? 0 : 1}].id`);
        assert.match(item.fix, new RegExp(`pages/${item.navigationId}\\.yml`));
        assertActionable(item);
      });
    }
  );
});

test('配置诊断：重复 navigation id 应报错并给出唯一 id 修复片段', () => {
  withTempConfig(
    {
      'config/user/site.yml': [
        'title: 测试',
        'navigation:',
        '  - name: 常用',
        '    id: common',
        '  - name: 重复',
        '    id: common',
        '',
      ].join('\n'),
      'config/user/pages/common.yml': 'title: 常用\ntemplate: page\ncategories: []\n',
    },
    (ctx) => {
      const diagnostics = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
      const duplicates = byCode(diagnostics, 'duplicate-navigation-id');
      assert.equal(duplicates.length, 1);
      assert.equal(duplicates[0].severity, 'error');
      assert.ok(duplicates[0].file.endsWith('/config/user/site.yml'));
      assert.equal(duplicates[0].field, 'navigation[1].id');
      assert.equal(duplicates[0].navigationId, 'common');
      assert.match(duplicates[0].reason, /页面 id 重复：common/);
      assert.match(duplicates[0].fix, /navigation:/);
      assert.match(duplicates[0].fix, /id: common/);
      assertActionable(duplicates[0]);
    }
  );
});

test('配置诊断：navigation id 与页面文件名疑似错别字应提示合并修复', () => {
  withTempConfig(
    {
      'config/user/site.yml': [
        'title: 测试',
        'navigation:',
        '  - name: 项目',
        '    id: project',
        '',
      ].join('\n'),
      'config/user/pages/projects.yml': 'title: 项目\ntemplate: projects\ncategories: []\n',
    },
    (ctx) => {
      const diagnostics = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
      const typos = byCode(diagnostics, 'typo-navigation-id');
      assert.equal(typos.length, 1);
      assert.equal(typos[0].severity, 'warning');
      assert.equal(typos[0].field, 'navigation[0].id');
      assert.equal(typos[0].navigationId, 'project');
      assert.equal(typos[0].pageId, 'projects');
      assert.match(typos[0].reason, /疑似不一致/);
      assert.match(typos[0].fix, /id: projects/);
      assertActionable(typos[0]);
      assert.equal(byCode(diagnostics, 'missing-page-file').length, 0);
      assert.equal(byCode(diagnostics, 'orphan-page').length, 0);
    }
  );
});

test('配置诊断：孤儿页应报错并提示 hidden: true 或删除文件', () => {
  withTempConfig(
    {
      'config/user/site.yml': [
        'title: 测试',
        'navigation:',
        '  - name: 常用',
        '    id: common',
        '',
      ].join('\n'),
      'config/user/pages/common.yml': 'title: 常用\ntemplate: page\ncategories: []\n',
      'config/user/pages/labs.yml': 'title: 实验页\ntemplate: page\ncategories: []\n',
    },
    (ctx) => {
      const diagnostics = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
      const orphans = byCode(diagnostics, 'orphan-page');
      assert.equal(orphans.length, 1);
      assert.equal(orphans[0].severity, 'error');
      assert.ok(orphans[0].file.endsWith('/config/user/pages/labs.yml'));
      assert.equal(orphans[0].field, 'navigation[].id');
      assert.equal(orphans[0].navigationId, 'labs');
      assert.equal(orphans[0].pageId, 'labs');
      assert.match(orphans[0].reason, /未在 navigation 中声明/);
      assert.match(orphans[0].fix, /hidden: true/);
      assert.match(orphans[0].fix, /id: labs/);
      assertActionable(orphans[0]);
    }
  );
});

test('配置诊断：隐藏页缺少配置文件应提示，声明完整时不报错', () => {
  withTempConfig(
    {
      'config/user/site.yml': [
        'title: 测试',
        'navigation:',
        '  - name: 常用',
        '    id: common',
        '  - name: 实验页',
        '    id: labs',
        '    hidden: true',
        '',
      ].join('\n'),
      'config/user/pages/common.yml': 'title: 常用\ntemplate: page\ncategories: []\n',
    },
    (ctx) => {
      const diagnostics = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
      const hidden = byCode(diagnostics, 'hidden-page-missing-config');
      assert.equal(hidden.length, 1);
      assert.equal(hidden[0].severity, 'warning');
      assert.equal(hidden[0].field, 'navigation[1].id');
      assert.equal(hidden[0].navigationId, 'labs');
      assert.match(hidden[0].reason, /隐藏页/);
      assert.match(hidden[0].fix, /pages\/labs\.yml/);
      assertActionable(hidden[0]);

      fs.writeFileSync(
        path.join(ctx.configDir, 'pages', 'labs.yml'),
        'title: 实验页\ntemplate: page\ncategories: []\n',
        'utf8'
      );
      const complete = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
      assert.deepEqual(complete, []);
    }
  );
});

test('配置诊断：旧版单文件配置应提示迁移到 config/user 并给出示例', () => {
  withTempConfig({ 'config.yml': 'title: 旧站\nnavigation: []\n' }, (ctx) => {
    const diagnostics = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
    const legacy = byCode(diagnostics, 'legacy-config');
    assert.equal(legacy.length, 1);
    assert.equal(legacy[0].severity, 'error');
    assert.equal(legacy[0].file, 'config.yml');
    assert.match(legacy[0].reason, /不再读取旧版单文件配置/);
    assert.match(legacy[0].fix, /config\/user\/site\.yml/);
    assert.match(legacy[0].fix, /docs\/migrations\/2026-12-31\.md/);
    assertActionable(legacy[0]);
    assert.equal(byCode(diagnostics, 'missing-config-dir').length, 1);
  });

  withTempConfig(
    {
      'config.yml': 'title: 旧站\n',
      'config/user/site.yml': [
        'title: 新站',
        'navigation:',
        '  - name: 常用',
        '    id: common',
        '',
      ].join('\n'),
      'config/user/pages/common.yml': 'title: 常用\ntemplate: page\ncategories: []\n',
    },
    (ctx) => {
      const diagnostics = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
      const legacy = byCode(diagnostics, 'legacy-config');
      assert.equal(legacy.length, 1);
      assert.equal(legacy[0].severity, 'warning');
      assert.deepEqual(getConfigDiagnosticErrors(diagnostics), []);
    }
  );
});

test('配置诊断：schema 字段错误应映射到具体文件、字段与关联 navigation.id', () => {
  withTempConfig(
    {
      'config/user/site.yml': [
        'title: 测试',
        'typo_title: 拼写错误',
        'navigation:',
        '  - name: 常用',
        '    id: common',
        '',
      ].join('\n'),
      'config/user/pages/common.yml': [
        'title: 常用',
        'template: page',
        'categories:',
        '  - name: 工具',
        '    sites:',
        '      - name: 示例',
        '        url: 123',
        '',
      ].join('\n'),
    },
    (ctx) => {
      const diagnostics = diagnoseConfigDirectory(ctx.configDir, { rootDir: ctx.root });
      const fieldIssues = byCode(diagnostics, 'invalid-field');
      const siteIssue = fieldIssues.find((item) => item.field === 'typo_title');
      assert.ok(siteIssue, '应报告 site.yml 未知字段');
      assert.ok(siteIssue.file.endsWith('/config/user/site.yml'));
      assert.match(siteIssue.reason, /不支持的字段：typo_title/);
      assert.match(siteIssue.fix, /typo_title/);
      assertActionable(siteIssue);

      const pageIssue = fieldIssues.find((item) => item.field === 'categories[0].sites[0].url');
      assert.ok(pageIssue, '应报告页面站点字段类型错误');
      assert.ok(pageIssue.file.endsWith('/config/user/pages/common.yml'));
      assert.equal(pageIssue.pageId, 'common');
      assert.equal(pageIssue.navigationId, 'common');
      assert.match(pageIssue.reason, /url 必须是字符串/);
      assert.equal(pageIssue.fix, 'url: https://example.com');
      assertActionable(pageIssue);
    }
  );
});

test('config:doctor：只读报告输出结构化诊断，错误退出 1，健康配置退出 0', () => {
  const root = makeTempDir();
  try {
    writeFiles(root, {
      'broken/site.yml': [
        'title: 测试',
        'navigation:',
        '  - name: 常用',
        '    id: common',
        '',
      ].join('\n'),
    });
    const broken = spawnSync(
      process.execPath,
      ['-r', registerScript, doctorScript, '--dir', path.join(root, 'broken')],
      { cwd: root, encoding: 'utf8' }
    );
    assert.equal(broken.status, 1, broken.stderr || broken.stdout);
    const output = broken.stdout + broken.stderr;
    assert.match(output, /\[error\] missing-pages-dir/);
    assert.match(output, /文件：/);
    assert.match(output, /字段：/);
    assert.match(output, /最小修复片段：/);
    assert.match(output, /navigation\.id：common/);
    assert.match(output, /只读检查，未修改任何文件/);
    assert.equal(fs.existsSync(path.join(root, 'broken', 'pages')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  for (const dir of ['config/_default', 'config/templates/minimal']) {
    const healthy = spawnSync(
      process.execPath,
      ['-r', registerScript, doctorScript, '--dir', dir],
      { cwd: repoRoot, encoding: 'utf8' }
    );
    assert.equal(healthy.status, 0, healthy.stderr || healthy.stdout);
    assert.match(healthy.stdout + healthy.stderr, /未发现配置问题/);
  }
});
