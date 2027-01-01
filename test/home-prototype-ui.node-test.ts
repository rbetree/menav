const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

test('首页标题区：时间并入标题区，移除独立时钟卡片与待办模块', () => {
  const home = read('src/components/HomeDashboard.astro');
  assert.ok(home.includes('class="dashboard-welcome"'));
  assert.ok(home.includes('id="dashboard-clock"'));
  assert.ok(home.includes('id="dashboard-date"'));
  assert.ok(!home.includes('dashboard-clock-card'));
  assert.ok(!home.includes('dashboard-stats'));
  assert.ok(!home.includes('menavTodoApp'));
  assert.ok(!home.includes('menav_todos_v1'));
  assert.ok(!home.includes('todo-list'));
});

test('底部悬浮导航：复用导航项并带有滑动选中指示块', () => {
  const layout = read('src/layouts/DefaultLayout.astro');
  assert.ok(layout.includes('class="bottom-nav"'));
  assert.ok(layout.includes('bottom-nav-indicator'));
  assert.ok(layout.includes('bottom-nav-item'));
  assert.ok(layout.includes('data-type="bottom-nav-item"'));
  assert.ok(layout.includes("aria-current={isActive ? 'page' : undefined}"));

  const router = read('src/runtime/app/router.ts');
  assert.ok(router.includes('syncBottomNavIndicator'));
  assert.ok(router.includes('--bottom-nav-indicator-x'));
  assert.ok(router.includes('--bottom-nav-indicator-width'));
  assert.ok(router.includes('bottomNavItems'));
});

test('底部悬浮导航样式：与右下角按钮一致的半透明表面和滑动过渡', () => {
  const css = read('assets/styles/_bottom-nav.css');
  assert.ok(css.includes('background: var(--surface-frosted)'));
  assert.ok(css.includes('backdrop-filter: blur(12px)'));
  assert.ok(css.includes('.bottom-nav-indicator'));
  assert.ok(css.includes('transform 0.3s var(--bottom-nav-ease-out)'));
  assert.ok(css.includes('max-width: 768px'));
});

test('站点卡片：单行省略、无右侧箭头、图标不再套方框', () => {
  const css = read('assets/styles/_cards.css');
  assert.ok(css.includes('white-space: nowrap'));
  assert.ok(css.includes('text-overflow: ellipsis'));
  assert.ok(!css.includes("content: '›'"));
  assert.ok(!css.includes('site-card::after'));
  assert.ok(css.includes('background: transparent'));
  assert.ok(!css.includes('--mn-card-hover-bg'));

  const responsive = read('assets/styles/_responsive.css');
  assert.ok(!responsive.includes('-webkit-line-clamp: 2'));
  assert.ok(!responsive.includes('.site-card h3'));
  assert.ok(responsive.includes('display: none;'));
});

test('分类容器：沿用原型扁平分组，不再用外框包裹卡片', () => {
  const css = read('assets/styles/_category.css');
  const categoryBlock = css.slice(css.indexOf('.category {'), css.indexOf('.category-level-1 +'));
  assert.ok(categoryBlock.includes('background: none'));
  assert.ok(categoryBlock.includes('border: none'));
  assert.ok(categoryBlock.includes('box-shadow: none'));
  assert.ok(categoryBlock.includes('padding: 0'));
  assert.ok(css.includes('.category-level-1 + .category-level-1'));
});
