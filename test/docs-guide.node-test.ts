const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const {
  auditAiEntry,
  auditDocLinks,
  auditDocs,
  auditPublicDocsPrivacy,
  auditReadmeShowcase,
  extractNpmRunCommands,
} = require('../scripts/audit-final.ts');

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function listPublicDocFiles() {
  const files = ['README.md', 'AGENTS.md', 'CLAUDE.md'];
  const walk = (dir) => {
    fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).forEach((entry) => {
      const relative = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(relative);
      else if (entry.name.endsWith('.md')) files.push(relative);
    });
  };
  walk('docs');
  return files;
}

test('文档命令：按代码块中的真实命令匹配，dev:offline 不计为 dev', () => {
  const commands = extractNpmRunCommands('```bash\nnpm run dev:offline\nnpm run build -- --x\n```');
  assert.deepEqual(commands.sort(), ['npm run build', 'npm run dev:offline']);
  assert.equal(commands.includes('npm run dev'), false);

  const commented = extractNpmRunCommands('```bash\n# npm run dev\nnpm run check # 注释\n```');
  assert.deepEqual(commented, ['npm run check']);

  const silent = extractNpmRunCommands(
    '```bash\nnpm run --silent setup -- --target local --json\n```'
  );
  assert.deepEqual(silent, ['npm run setup']);
});

test('文档命令：开发指南维护完整清单，其余文档的命令都存在于 package.json', () => {
  assert.doesNotThrow(() => auditDocs());

  const scripts = JSON.parse(read('package.json')).scripts;
  const readmeCommands = extractNpmRunCommands(read('README.md'));
  assert.ok(readmeCommands.includes('npm run dev:offline'));
  assert.ok(readmeCommands.includes('npm run init-config'));
  assert.ok(readmeCommands.includes('npm run build'));
  readmeCommands.forEach((command) => {
    assert.ok(scripts[command.slice('npm run '.length)], `README 命令应可执行：${command}`);
  });
});

test('文档链接与锚点：相对链接、锚点、两张海报图片均有效', () => {
  assert.doesNotThrow(() => auditDocLinks());
  assert.doesNotThrow(() => auditReadmeShowcase());

  const readme = read('README.md');
  assert.ok(readme.includes('docs/images/menav-dark.jpg'));
  assert.ok(readme.includes('docs/images/menav-light.jpg'));
  assert.equal(readme.includes('star-history.com'), false, 'README 不应保留历史图');
  assert.match(readme, /<img[^>]*\salt="[^"]+"/, 'README 海报应保留有意义的 alt');
});

test('根级 AI 规则：AGENTS.md 仅放行根级，CLAUDE.md 保持极短转引', () => {
  assert.doesNotThrow(() => auditAiEntry());
  assert.doesNotThrow(() => auditPublicDocsPrivacy());

  const rootIgnored = spawnSync('git', ['check-ignore', '-q', 'AGENTS.md'], { cwd: repoRoot });
  assert.equal(rootIgnored.status, 1, '根级 AGENTS.md 不应被忽略');

  const nestedIgnored = spawnSync('git', ['check-ignore', '-q', 'docs/AGENTS.md'], {
    cwd: repoRoot,
  });
  assert.equal(nestedIgnored.status, 0, '子目录 AGENTS.md 仍应被忽略');

  const claude = read('CLAUDE.md');
  assert.ok(claude.includes('AGENTS.md'));
  assert.equal(claude.includes('D:/CODE'), false, 'CLAUDE.md 不应包含本机路径');
  assert.equal(claude.includes('menav-private'), false, 'CLAUDE.md 不应包含私人仓库信息');
});

test('公开文档：不包含本机路径、私有文档目录或私人仓库名', () => {
  listPublicDocFiles().forEach((file) => {
    const content = read(file);
    for (const token of ['D:/CODE', 'C:\\Users', 'docs-myself', 'menav-private']) {
      assert.equal(content.includes(token), false, `${file} 不应包含 ${token}`);
    }
  });
});
