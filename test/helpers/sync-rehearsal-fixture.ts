const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const templatePath = path.join(
  repoRoot,
  'scripts',
  'templates',
  'personal-sync',
  'protection.json'
);

const FAKE_BUILD = `const fs = require('node:fs');
const path = require('node:path');

if (process.env.MENAV_REHEARSAL_FAKE_BUILD_FAIL === '1') {
  console.error('fake build: forced failure');
  process.exit(1);
}

const root = process.cwd();
const siteFile = path.join(root, 'config', 'user', 'site.yml');
const bookmarksFile = path.join(root, 'config', 'user', 'pages', 'bookmarks.yml');
if (!fs.existsSync(siteFile) || !fs.existsSync(bookmarksFile)) {
  console.error('fake build: missing user config');
  process.exit(1);
}

const siteYml = fs.readFileSync(siteFile, 'utf8');
const titleMatch = siteYml.match(/^title:\\s*(.+)$/m);
const title = titleMatch ? titleMatch[1].trim() : 'Demo';
const bookmarksYml = fs.readFileSync(bookmarksFile, 'utf8');

const sites = [];
const sitePattern = /-\\s*name:\\s*'([^']+)'\\s*\\n\\s*url:\\s*'([^']+)'/g;
let match;
while ((match = sitePattern.exec(bookmarksYml))) {
  sites.push({ name: match[1], url: match[2] });
}

fs.mkdirSync(path.join(root, 'public', 'assets'), { recursive: true });
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'public', 'script.js'), '// generated runtime\\n');
fs.writeFileSync(path.join(root, 'public', 'favicon.ico'), 'generated-favicon\\n');

const html = [
  '<!doctype html>',
  '<title>' + title + '</title>',
  '<main>',
  '<template data-page-template="bookmarks">',
  ...sites.map((site) => '<a href="' + site.url + '">' + site.name + '</a>'),
  '</template>',
  '</main>',
].join('\\n');
fs.writeFileSync(path.join(root, 'dist', 'index.html'), html + '\\n');

const items = sites.map((site) => ({
  pageId: 'bookmarks',
  title: site.name,
  url: site.url,
  type: 'site',
}));
fs.writeFileSync(
  path.join(root, 'dist', 'search-index.json'),
  JSON.stringify({ schemaVersion: 1, generatedAt: new Date().toISOString(), items }, null, 2) +
    '\\n'
);
console.log('fake build ok: ' + sites.length + ' sites');
`;

const FIXTURE_GITIGNORE = `dist/
dev/
public/assets/
public/pinyin-match.js
public/script.js
public/menav-config.json
public/search-index.json
public/menav.svg
public/favicon.ico
public/.menav-snapshot-assets.json
`;

function writeFile(rootDir: string, relativePath: string, content: string): void {
  const target = path.join(rootDir, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function readFile(rootDir: string, relativePath: string): string {
  return fs.readFileSync(path.join(rootDir, ...relativePath.split('/')), 'utf8');
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitStatus(cwd: string, args: string[]): number {
  try {
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return 0;
  } catch (error) {
    return typeof error.status === 'number' ? error.status : 1;
  }
}

function configureRepo(dir: string): void {
  git(dir, ['config', 'user.name', 'Rehearsal Bot']);
  git(dir, ['config', 'user.email', 'rehearsal@example.invalid']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
}

function initRepo(dir: string, bare = false): void {
  fs.mkdirSync(dir, { recursive: true });
  if (bare) git(dir, ['init', '--bare', '-b', 'main']);
  else git(dir, ['init', '-b', 'main']);
  if (!bare) configureRepo(dir);
}

function commitAll(dir: string, message: string): string {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function loadFixtureManifest() {
  const manifest = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  manifest.verification.build.command = 'node tools/fake-build.cjs';
  return manifest;
}

function createRehearsalFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-sync-rehearsal-test-'));
  const upstreamDir = path.join(root, 'upstream');
  const originDir = path.join(root, 'origin.git');
  const privateDir = path.join(root, 'private');

  initRepo(upstreamDir);
  writeFile(upstreamDir, 'README.md', '# 虚构公开仓库\n\n用于同步演练的虚构目录。\n');
  writeFile(upstreamDir, 'config/_default/site.yml', 'title: 虚构默认站点\n');
  writeFile(
    upstreamDir,
    'config/_default/pages/bookmarks.yml',
    'title: 书签\ntemplate: bookmarks\n'
  );
  writeFile(upstreamDir, 'assets/styles/base.css', 'body { color: #111; }\n');
  writeFile(upstreamDir, 'tools/fake-build.cjs', FAKE_BUILD);
  writeFile(upstreamDir, '.github/workflows/deploy.yml', 'name: Deploy\n');
  writeFile(upstreamDir, '.gitignore', FIXTURE_GITIGNORE);
  commitAll(upstreamDir, 'chore: 初始化虚构公开仓库');

  initRepo(originDir, true);

  git(root, ['-c', 'core.autocrlf=false', 'clone', upstreamDir, privateDir]);
  configureRepo(privateDir);
  git(privateDir, ['remote', 'rename', 'origin', 'upstream']);
  git(privateDir, ['remote', 'add', 'origin', originDir]);
  git(privateDir, ['push', '-u', 'origin', 'main']);

  writeFile(privateDir, 'config/user/site.yml', 'title: 虚构个人导航\ndescription: 演练用配置\n');
  writeFile(
    privateDir,
    'config/user/pages/bookmarks.yml',
    [
      'title: 书签',
      'template: bookmarks',
      'categories:',
      "  - name: '示例分类'",
      '    sites:',
      "      - name: '示例站点'",
      "        url: 'https://example.com/'",
      "      - name: '本地图标站点'",
      "        url: 'https://example.org/'",
      "        faviconUrl: 'assets/icons/local.svg'",
      '',
    ].join('\n')
  );
  writeFile(privateDir, 'content/about.md', '# 关于\n\n用户原始内容\n');
  writeFile(privateDir, 'assets/icons/local.svg', '<svg>user-icon</svg>\n');
  writeFile(privateDir, 'public/custom/note.txt', '个人 public 资源\n');
  writeFile(
    privateDir,
    '.github/workflows/sync.yml',
    'name: Sync from Public Repo\n# 个人同步工作流\n'
  );
  const privateCommit = commitAll(privateDir, 'chore: 初始化个人配置与资源');
  git(privateDir, ['push', 'origin', 'main']);

  return {
    root,
    upstreamDir,
    originDir,
    privateDir,
    manifest: loadFixtureManifest(),
    privateCommit,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function commitUpstreamChanges(
  fixture: { upstreamDir: string },
  changes: Record<string, string>,
  message: string
): string {
  Object.entries(changes).forEach(([relativePath, content]) => {
    writeFile(fixture.upstreamDir, relativePath, content);
  });
  return commitAll(fixture.upstreamDir, message);
}

function commitPrivateChanges(
  fixture: { privateDir: string },
  changes: Record<string, string>,
  message: string
): string {
  Object.entries(changes).forEach(([relativePath, content]) => {
    writeFile(fixture.privateDir, relativePath, content);
  });
  return commitAll(fixture.privateDir, message);
}

function originMainSha(fixture: { originDir: string }): string {
  return git(fixture.originDir, ['rev-parse', 'refs/heads/main']);
}

function listBranches(repoDir: string): string[] {
  return git(repoDir, ['branch', '--format=%(refname:short)']).split(/\r?\n/).filter(Boolean);
}

module.exports = {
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
};
