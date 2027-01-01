const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { chromium } = require('playwright');
const { startServer } = require('../../scripts/serve-dist.ts');
const { createLogger, startTimer } = require('../../src/lib/logging/logger.ts');

const log = createLogger('browser-contract');

async function waitForMenav(page) {
  await page.waitForFunction(() => Boolean(document.getElementById('menav-runtime-config')), null, {
    timeout: 5000,
  });
}

async function openPage(page, baseUrl, pathAndQuery = '/') {
  await page.goto(`${baseUrl}${pathAndQuery}`, { waitUntil: 'domcontentloaded' });
  await waitForMenav(page);
}

function parseRgba(input) {
  const match = String(input).match(
    /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i
  );
  if (!match) return null;

  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] == null ? 1 : Number(match[4]),
  };
}

async function waitForRouteState(page, expected) {
  await page.waitForFunction(
    ({ pageId, hash }) => {
      const activePageId = document.querySelector('.page.active')?.id || '';
      const activeNavId =
        document.querySelector('.nav-item.active')?.getAttribute('data-page') || '';
      const currentHash = decodeURIComponent((location.hash || '').replace(/^#/, ''));
      const pageMatches = activePageId === pageId && activeNavId === pageId;
      const hashMatches = typeof hash === 'string' ? currentHash === hash : true;

      return pageMatches && hashMatches;
    },
    expected,
    { timeout: 5000 }
  );
}

async function assertNoConsoleErrors(messages) {
  const errors = messages.filter((message) => message.type === 'error');
  assert.deepEqual(errors, [], `浏览器控制台不应输出 error：${JSON.stringify(errors)}`);
}

async function runRouteContract(page, baseUrl) {
  await openPage(page, baseUrl, '/');

  const categoryCardStyle = await page.evaluate(() => {
    const category = document.querySelector('.page.active .category');
    const style = category ? getComputedStyle(category) : null;
    return {
      backgroundImage: style?.backgroundImage || '',
      boxShadow: style?.boxShadow || '',
    };
  });
  assert.match(categoryCardStyle.backgroundImage, /linear-gradient/, '分类大卡片应保留渐变背景');
  assert.notEqual(categoryCardStyle.boxShadow, 'none', '分类大卡片应有阴影与页面背景区分');

  const routeState = await page.evaluate(() => {
    const navItems = Array.from(document.querySelectorAll('.nav-item[data-page]'));
    const pageIds = navItems.map((item) => item.getAttribute('data-page')).filter(Boolean);
    const firstPageId = pageIds[0] || '';
    const getTemplatePage = (pageId) =>
      document
        .querySelector(`template[data-page-template="${CSS.escape(pageId)}"]`)
        ?.content.querySelector('.page') || null;
    // 目标页必须仍在模板中，优先选择带分类折叠的页面用于后续断言
    const templatePageIds = pageIds.filter(
      (id) => id !== firstPageId && !document.getElementById(id) && getTemplatePage(id)
    );
    const targetPageId =
      templatePageIds.find((id) => getTemplatePage(id)?.querySelector('[data-toggle]')) ||
      templatePageIds[0] ||
      '';
    const targetPage = targetPageId ? getTemplatePage(targetPageId) : null;
    const targetSubmenu = targetPageId
      ? document.querySelector(
          `.submenu-item[data-page="${CSS.escape(targetPageId)}"][data-category-id]`
        )
      : null;
    const categoryId = targetSubmenu ? targetSubmenu.getAttribute('data-category-id') : '';

    return {
      pageIds,
      firstPageId,
      targetPageId,
      categoryId,
      targetInTemplate: Boolean(targetPage),
      targetInDocument: Boolean(targetPageId && document.getElementById(targetPageId)),
      templatePageId: targetPage ? targetPage.id : '',
      documentPageIds: [...document.querySelectorAll('.page[id]')].map((page) => page.id),
      searchTerm: targetPage?.querySelector('.site-card')?.getAttribute('data-name') || '',
    };
  });

  assert.ok(routeState.pageIds.length >= 2, '浏览器契约需要至少两个导航页');
  assert.ok(routeState.targetPageId, '浏览器契约需要至少一个模板化导航页');
  assert.equal(routeState.targetInTemplate, true, '初始非活动页应位于 template 中');
  assert.equal(routeState.targetInDocument, false, '初始非活动页不应出现在文档 DOM');
  assert.equal(routeState.templatePageId, routeState.targetPageId);
  assert.ok(
    routeState.documentPageIds.includes(routeState.firstPageId),
    '初始活动页应保持 eager 渲染'
  );
  assert.ok(routeState.documentPageIds.includes('search-results'), '搜索结果页应保持 eager 渲染');
  assert.ok(
    !routeState.documentPageIds.includes(routeState.targetPageId),
    '非活动模板页不应提前实例化'
  );

  const hoverCard = page.locator('.page.active .site-card').first();
  assert.ok((await hoverCard.count()) > 0, '浏览器契约需要至少一张站点卡片');
  await hoverCard.hover();
  await page.waitForTimeout(350);
  const hoverLayout = await hoverCard.evaluate((card) => {
    const inner = card.closest('.collapse-content-inner');
    return {
      cardTop: card.getBoundingClientRect().top,
      innerTop: inner ? inner.getBoundingClientRect().top : null,
      innerOverflow: inner ? getComputedStyle(inner).overflow : '',
    };
  });
  assert.ok(hoverLayout.innerTop !== null, '站点卡片应位于可折叠内容容器内');
  assert.ok(
    hoverLayout.cardTop >= hoverLayout.innerTop,
    '卡片悬停上移后不应被容器裁切：' + JSON.stringify(hoverLayout)
  );

  await page.evaluate((targetPageId) => {
    document.querySelector(`.nav-item[data-page="${CSS.escape(targetPageId)}"]`)?.click();
  }, routeState.targetPageId);
  await waitForRouteState(page, { pageId: routeState.targetPageId });

  const afterClick = await page.evaluate((targetPageId) => {
    const pageIds = [...document.querySelectorAll('.page[id]')].map((page) => page.id);
    const idCounts = new Map();
    document.querySelectorAll('[id]').forEach((node) => {
      idCounts.set(node.id, (idCounts.get(node.id) || 0) + 1);
    });

    return {
      activePageId: document.querySelector('.page.active')?.id || '',
      activeNavId: document.querySelector('.nav-item.active')?.getAttribute('data-page') || '',
      path: `${location.pathname}${location.search}${location.hash}`,
      targetInDocument: Boolean(document.getElementById(targetPageId)),
      targetPageCount: pageIds.filter((id) => id === targetPageId).length,
      duplicateIds: [...idCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id),
    };
  }, routeState.targetPageId);
  assert.equal(afterClick.activePageId, routeState.targetPageId);
  assert.equal(afterClick.activeNavId, routeState.targetPageId);
  assert.match(afterClick.path, new RegExp(`[?&]page=${routeState.targetPageId}`));
  assert.equal(afterClick.targetInDocument, true, '点击后模板应克隆为真实页面');
  assert.equal(afterClick.targetPageCount, 1, '克隆后不应出现重复页面');
  assert.deepEqual(afterClick.duplicateIds, [], '克隆后文档中不应出现重复 id');

  const nestedState = await page.evaluate(async (targetPageId) => {
    const page = document.getElementById(targetPageId);
    const header = page?.querySelector('[data-toggle="category"], [data-toggle="group"]') || null;
    const container = header?.parentElement || null;
    const button = header?.querySelector('.category-toggle-btn, .group-toggle-btn') || null;
    const content =
      container?.querySelector(':scope > .category-content, :scope > .group-content') || null;
    if (!container || !button || !content) return { available: false };

    const beforeCollapsed = container.classList.contains('collapsed');
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const toggledCollapsed = container.classList.contains('collapsed');
    const ariaExpanded = button.getAttribute('aria-expanded');
    const inert = content.inert;
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    return {
      available: true,
      beforeCollapsed,
      toggledCollapsed,
      ariaExpanded,
      inert,
      restored: container.classList.contains('collapsed') === beforeCollapsed,
    };
  }, routeState.targetPageId);
  assert.equal(nestedState.available, true, '克隆页应包含可折叠分类');
  assert.notEqual(nestedState.toggledCollapsed, nestedState.beforeCollapsed);
  assert.equal(nestedState.ariaExpanded, String(!nestedState.toggledCollapsed));
  assert.equal(nestedState.inert, nestedState.toggledCollapsed);
  assert.equal(nestedState.restored, true);

  const batchToggleState = await page.evaluate(async (targetPageId) => {
    const page = document.getElementById(targetPageId);
    const toggle = document.getElementById('category-toggle');
    if (!page || !toggle) return { available: false };

    const containers = () =>
      [...page.querySelectorAll('.category, .group')].filter((element) =>
        Boolean(
          element.querySelector(
            ':scope > .category-header[data-toggle="category"], :scope > .group-header[data-toggle="group"]'
          )
        )
      );
    const total = containers().length;
    if (total === 0) return { available: false };

    toggle.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const firstCollapsed = containers().filter((element) =>
      element.classList.contains('collapsed')
    ).length;
    const firstAria = toggle.getAttribute('aria-expanded');
    toggle.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const secondCollapsed = containers().filter((element) =>
      element.classList.contains('collapsed')
    ).length;

    return { available: true, total, firstCollapsed, firstAria, secondCollapsed };
  }, routeState.targetPageId);
  assert.equal(batchToggleState.available, true, '克隆页应支持批量展开/收起');
  assert.ok(
    batchToggleState.firstCollapsed === 0 ||
      batchToggleState.firstCollapsed === batchToggleState.total,
    '批量开关应统一当前页的折叠状态'
  );
  assert.equal(batchToggleState.firstAria, String(batchToggleState.firstCollapsed === 0));
  assert.ok(
    batchToggleState.secondCollapsed === 0 ||
      batchToggleState.secondCollapsed === batchToggleState.total,
    '再次批量开关应统一反转折叠状态'
  );

  if (routeState.categoryId) {
    await page.evaluate((targetPageId) => {
      document
        .querySelector(`.submenu-item[data-page="${CSS.escape(targetPageId)}"][data-category-id]`)
        ?.click();
    }, routeState.targetPageId);
    await waitForRouteState(page, {
      pageId: routeState.targetPageId,
      hash: routeState.categoryId,
    });

    const afterSubmenu = await page.evaluate(() => ({
      path: `${location.pathname}${location.search}${location.hash}`,
    }));
    assert.ok(
      afterSubmenu.path.includes(`#${encodeURIComponent(routeState.categoryId)}`),
      '分类点击应写入 hash 深链接'
    );
  }

  await page.goBack({ waitUntil: 'domcontentloaded' });
  await waitForRouteState(page, {
    pageId: routeState.categoryId ? routeState.targetPageId : routeState.pageIds[0],
  });
  const afterBack = await page.evaluate(() => ({
    activePageId: document.querySelector('.page.active')?.id || '',
    path: `${location.pathname}${location.search}${location.hash}`,
  }));
  assert.equal(
    afterBack.activePageId,
    routeState.categoryId ? routeState.targetPageId : routeState.pageIds[0]
  );

  await page.goForward({ waitUntil: 'domcontentloaded' });
  await waitForRouteState(page, {
    pageId: routeState.targetPageId,
    hash: routeState.categoryId || undefined,
  });

  // 深链接刷新：目标页仍从模板克隆，且不会产生重复 DOM
  await openPage(page, baseUrl, `/?page=${encodeURIComponent(routeState.targetPageId)}`);
  await waitForRouteState(page, { pageId: routeState.targetPageId });
  const afterDeepLink = await page.evaluate((targetPageId) => {
    const pageIds = [...document.querySelectorAll('.page[id]')].map((page) => page.id);
    return {
      activePageId: document.querySelector('.page.active')?.id || '',
      activeNavId: document.querySelector('.nav-item.active')?.getAttribute('data-page') || '',
      inDocument: Boolean(document.getElementById(targetPageId)),
      pageCount: pageIds.filter((id) => id === targetPageId).length,
    };
  }, routeState.targetPageId);
  assert.equal(afterDeepLink.activePageId, routeState.targetPageId);
  assert.equal(afterDeepLink.activeNavId, routeState.targetPageId);
  assert.equal(afterDeepLink.inDocument, true, '深链接刷新后应克隆目标模板页');
  assert.equal(afterDeepLink.pageCount, 1, '深链接刷新后不应重复克隆');

  // 搜索重置需回到已克隆的模板页，state.pages 缓存失效后仍能正确切换
  await page.evaluate((term) => {
    const search = document.querySelector('#search');
    if (!search) return;
    search.value = term;
    search.dispatchEvent(new Event('input', { bubbles: true }));
  }, routeState.searchTerm || 'a');
  await page.waitForFunction(
    () => Boolean(document.querySelector('#search-results')?.classList.contains('active')),
    null,
    { timeout: 5000 }
  );
  await page.evaluate(() => {
    const search = document.querySelector('#search');
    if (!search) return;
    search.value = '';
    search.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
  });
  await waitForRouteState(page, { pageId: routeState.targetPageId });
  const afterSearchReset = await page.evaluate(
    (targetPageId) => ({
      activePageId: document.querySelector('.page.active')?.id || '',
      activePageCount: document.querySelectorAll('.page.active').length,
      inDocument: Boolean(document.getElementById(targetPageId)),
    }),
    routeState.targetPageId
  );
  assert.equal(afterSearchReset.activePageId, routeState.targetPageId);
  assert.equal(afterSearchReset.activePageCount, 1);
  assert.equal(afterSearchReset.inDocument, true);

  await openPage(page, baseUrl, '/?page=__missing__');
  const normalized = await page.evaluate(() => ({
    activePageId: document.querySelector('.page.active')?.id || '',
    path: `${location.pathname}${location.search}${location.hash}`,
  }));
  assert.equal(normalized.activePageId, routeState.pageIds[0]);
  assert.match(normalized.path, new RegExp(`[?&]page=${routeState.pageIds[0]}`));

  const response404 = await page.request.get(`${baseUrl}/missing-path`);
  assert.equal(response404.status(), 404);
}

async function runRuntimeConfigContract(page, baseUrl) {
  await openPage(page, baseUrl, '/');

  const runtimeConfigState = await page.evaluate(() => {
    const script = document.getElementById('menav-runtime-config');
    const parsed = script ? JSON.parse(script.textContent || '{}') : null;

    return {
      hasRuntimeConfig: Boolean(script),
      version: parsed?.version || '',
      hasIcons: Boolean(parsed?.icons && typeof parsed.icons === 'object'),
      homePageId: parsed?.data?.homePageId || '',
      pageRegistryCount: Array.isArray(parsed?.data?.pageRegistry)
        ? parsed.data.pageRegistry.length
        : 0,
      hasPageTemplates: Boolean(
        parsed?.data?.pageTemplates && typeof parsed.data.pageTemplates === 'object'
      ),
      leaksCategories: Object.prototype.hasOwnProperty.call(parsed?.data || {}, 'categories'),
      leaksSites: Object.prototype.hasOwnProperty.call(parsed?.data || {}, 'sites'),
      ogImage: document.querySelector('meta[property="og:image"]')?.getAttribute('content') || null,
      twitterImage:
        document.querySelector('meta[name="twitter:image"]')?.getAttribute('content') || null,
      twitterCard:
        document.querySelector('meta[name="twitter:card"]')?.getAttribute('content') || '',
    };
  });

  assert.equal(runtimeConfigState.hasRuntimeConfig, true);
  assert.ok(runtimeConfigState.version);
  assert.equal(runtimeConfigState.hasIcons, true);
  assert.ok(runtimeConfigState.homePageId);
  assert.ok(runtimeConfigState.pageRegistryCount > 0, '运行时配置应包含页面注册表');
  assert.equal(runtimeConfigState.hasPageTemplates, true);
  assert.equal(runtimeConfigState.leaksCategories, false);
  assert.equal(runtimeConfigState.leaksSites, false);
  assert.equal(runtimeConfigState.ogImage, null, '未配置站点地址时不应输出相对 og:image');
  assert.equal(runtimeConfigState.twitterImage, null, '未配置站点地址时不应输出相对 twitter:image');
  assert.equal(runtimeConfigState.twitterCard, 'summary');
}

async function runDomThemeSearchContract(page, baseUrl) {
  await openPage(page, baseUrl, '/');

  const domState = await page.evaluate(async () => {
    const nav = document.querySelector('.nav-item[data-page]');
    const category = document.querySelector('[data-type="category"]');
    const site = document.querySelector('[data-type="site"]');
    const social = document.querySelector('[data-type="social-link"]');
    const themeButton = document.querySelector('.theme-toggle');
    const search = document.querySelector('#search');

    themeButton?.click();
    await new Promise((resolve) => setTimeout(resolve, 350));
    const htmlHasLight = document.documentElement.classList.contains('light-theme');
    const surfaceFrosted = getComputedStyle(document.documentElement)
      .getPropertyValue('--surface-frosted')
      .trim();
    const searchBoxBg = document.querySelector('.search-box')
      ? getComputedStyle(document.querySelector('.search-box')).backgroundColor
      : '';

    if (search) {
      search.value = site?.getAttribute('data-name') || 'example';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    return {
      navAttrs: {
        type: nav?.getAttribute('data-type') || '',
        id: nav?.getAttribute('data-id') || '',
        page: nav?.getAttribute('data-page') || '',
      },
      categoryAttrs: {
        type: category?.getAttribute('data-type') || '',
        id: category?.getAttribute('data-id') || '',
        name: category?.getAttribute('data-name') || '',
      },
      siteAttrs: {
        type: site?.getAttribute('data-type') || '',
        name: site?.getAttribute('data-name') || '',
        url: site?.getAttribute('data-url') || '',
        icon: site?.getAttribute('data-icon') || '',
      },
      socialAttrs: {
        type: social?.getAttribute('data-type') || '',
        name: social?.getAttribute('data-name') || '',
        url: social?.getAttribute('data-url') || '',
      },
      htmlHasLight,
      surfaceFrosted,
      searchBoxBg,
      storedTheme: localStorage.getItem('theme') || '',
      searchPageActive:
        document.querySelector('#search-results')?.classList.contains('active') || false,
      searchHasState:
        document.querySelector('.search-box')?.classList.contains('has-results') ||
        document.querySelector('.search-box')?.classList.contains('no-results') ||
        false,
      searchSubtitle: document.querySelector('#search-results .subtitle')?.textContent || '',
    };
  });

  assert.equal(domState.navAttrs.type, 'nav-item');
  assert.ok(domState.navAttrs.id);
  assert.ok(domState.navAttrs.page);
  assert.equal(domState.categoryAttrs.type, 'category');
  assert.ok(domState.categoryAttrs.id || domState.categoryAttrs.name);
  assert.equal(domState.siteAttrs.type, 'site');
  assert.ok(domState.siteAttrs.name);
  assert.ok(domState.siteAttrs.url);
  assert.ok(domState.siteAttrs.icon);
  assert.equal(domState.socialAttrs.type, 'social-link');
  assert.ok(domState.socialAttrs.name);
  assert.ok(domState.socialAttrs.url);
  assert.equal(domState.htmlHasLight, true);
  assert.match(domState.surfaceFrosted, /240, 240, 235/);
  const searchBoxBg = parseRgba(domState.searchBoxBg);
  assert.ok(searchBoxBg, '搜索框背景色应为 rgba 格式');
  assert.ok(searchBoxBg.r >= 235 && searchBoxBg.g >= 235 && searchBoxBg.b >= 230);
  assert.ok(searchBoxBg.a >= 0.6 && searchBoxBg.a <= 0.75);
  assert.equal(domState.storedTheme, 'light');
  assert.equal(domState.searchPageActive, true);
  assert.equal(domState.searchHasState, true);
  assert.match(domState.searchSubtitle, /找到|未找到|加载/);

  await page.evaluate(() => {
    const search = document.querySelector('#search');
    if (search) {
      search.value = '';
      search.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    }
  });
  await page.waitForTimeout(100);
  const resetState = await page.evaluate(() => ({
    searchActive: document.querySelector('#search-results')?.classList.contains('active') || false,
    activePageId: document.querySelector('.page.active')?.id || '',
    activeNavId: document.querySelector('.nav-item.active')?.getAttribute('data-page') || '',
  }));
  assert.equal(resetState.searchActive, false);
  assert.equal(resetState.activePageId, resetState.activeNavId);
}

async function waitForBodyLoaded(page) {
  await page.waitForFunction(() => document.body.classList.contains('loaded'), null, {
    timeout: 5000,
  });
}

async function runSidebarBreakpointContract(page, baseUrl) {
  await openPage(page, baseUrl, '/');
  await waitForBodyLoaded(page);
  await page.evaluate(() => localStorage.setItem('sidebarCollapsed', 'false'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForMenav(page);
  await waitForBodyLoaded(page);

  const initialState = await page.evaluate(() => ({
    collapsed: document.querySelector('.sidebar')?.classList.contains('collapsed') || false,
    expanded: document.querySelector('.content')?.classList.contains('expanded') || false,
  }));
  assert.equal(initialState.collapsed, false);
  assert.equal(initialState.expanded, false);

  await page.evaluate(() => document.querySelector('.sidebar-toggle')?.click());
  await page.waitForFunction(
    () => document.querySelector('.sidebar')?.classList.contains('collapsed') === true,
    null,
    { timeout: 5000 }
  );
  const collapsedState = await page.evaluate(() => {
    const sidebar = document.querySelector('.sidebar');
    return {
      collapsed: sidebar?.classList.contains('collapsed') || false,
      expanded: document.querySelector('.content')?.classList.contains('expanded') || false,
      panelVisible: sidebar?.classList.contains('submenu-panel-visible') || false,
      ariaExpanded: sidebar?.querySelector('.sidebar-toggle')?.getAttribute('aria-expanded') || '',
    };
  });
  assert.equal(collapsedState.collapsed, true);
  assert.equal(collapsedState.expanded, true);
  assert.equal(collapsedState.panelVisible, false);
  assert.equal(collapsedState.ariaExpanded, 'false');

  await page.setViewportSize({ width: 600, height: 900 });
  await page.waitForFunction(
    () => {
      const sidebar = document.querySelector('.sidebar');
      const content = document.querySelector('.content');
      return Boolean(
        sidebar &&
        content &&
        !sidebar.classList.contains('collapsed') &&
        !content.classList.contains('expanded') &&
        sidebar.classList.contains('submenu-panel-visible')
      );
    },
    null,
    { timeout: 5000 }
  );
  assert.equal(
    await page.evaluate(() => localStorage.getItem('sidebarCollapsed')),
    'true',
    '窄屏不应清掉桌面折叠偏好'
  );

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForFunction(
    () => {
      const sidebar = document.querySelector('.sidebar');
      const content = document.querySelector('.content');
      return Boolean(
        sidebar &&
        content &&
        sidebar.classList.contains('collapsed') &&
        content.classList.contains('expanded') &&
        !sidebar.classList.contains('submenu-panel-visible')
      );
    },
    null,
    { timeout: 5000 }
  );

  await page.setViewportSize({ width: 600, height: 900 });
  const mobileLayout = await page.evaluate(() => {
    const content = document.querySelector('main.content');
    const contentStyle = content ? getComputedStyle(content) : null;
    const themeButton = document.querySelector('.theme-toggle');
    const themeStyle = themeButton ? getComputedStyle(themeButton) : null;
    const category =
      document.querySelector('.page.active .category') || document.querySelector('.category');
    return {
      paddingLeft: contentStyle ? parseFloat(contentStyle.paddingLeft) : NaN,
      paddingRight: contentStyle ? parseFloat(contentStyle.paddingRight) : NaN,
      buttonPosition: themeStyle?.position || '',
      categoryRight: category ? category.getBoundingClientRect().right : 0,
      viewportWidth: window.innerWidth,
    };
  });
  assert.equal(mobileLayout.buttonPosition, 'fixed', '移动端主题按钮应悬浮');
  assert.ok(
    Math.abs(mobileLayout.paddingLeft - mobileLayout.paddingRight) <= 1,
    '移动端内容左右留白应一致，不应为浮动按钮预留整列'
  );
  assert.ok(
    mobileLayout.categoryRight >= mobileLayout.viewportWidth - 30,
    '移动端分类卡片应延伸到视口右侧，浮动按钮叠加在内容之上：' + JSON.stringify(mobileLayout)
  );

  const mobileTitleLayout = await page.evaluate(() => {
    const title = document.querySelector('.page.active .site-card h3');
    if (!title) return null;
    const original = title.textContent;
    title.textContent = '很长的站点标题'.repeat(8);
    const style = getComputedStyle(title);
    const layout = {
      overflow: style.overflow || '',
      textOverflow: style.textOverflow || '',
      whiteSpace: style.whiteSpace || '',
      lineHeight: parseFloat(style.lineHeight) || 0,
      clientHeight: title.clientHeight,
      scrollHeight: title.scrollHeight,
      clientWidth: title.clientWidth,
      scrollWidth: title.scrollWidth,
    };
    title.textContent = original;
    return layout;
  });
  assert.ok(mobileTitleLayout, '浏览器契约需要一张可测量标题的站点卡片');
  assert.equal(mobileTitleLayout.whiteSpace, 'nowrap', '移动端标题应固定一行');
  assert.equal(mobileTitleLayout.overflow, 'hidden', '移动端标题超出应隐藏');
  assert.equal(mobileTitleLayout.textOverflow, 'ellipsis', '移动端标题超长应显示省略号');
  assert.ok(
    mobileTitleLayout.scrollWidth > mobileTitleLayout.clientWidth + 1,
    '移动端超长标题应横向截断：' + JSON.stringify(mobileTitleLayout)
  );
  assert.ok(
    mobileTitleLayout.clientHeight <= Math.ceil(mobileTitleLayout.lineHeight) + 2,
    '移动端标题不应换成多行撑高卡片：' + JSON.stringify(mobileTitleLayout)
  );

  // 窄屏加载时也保留偏好，回到桌面再恢复折叠
  await page.setViewportSize({ width: 600, height: 900 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForMenav(page);
  await waitForBodyLoaded(page);
  const mobileLoadState = await page.evaluate(() => ({
    collapsed: document.querySelector('.sidebar')?.classList.contains('collapsed') || false,
    expanded: document.querySelector('.content')?.classList.contains('expanded') || false,
    stored: localStorage.getItem('sidebarCollapsed'),
  }));
  assert.equal(mobileLoadState.collapsed, false);
  assert.equal(mobileLoadState.expanded, false);
  assert.equal(mobileLoadState.stored, 'true');

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForFunction(
    () => document.querySelector('.sidebar')?.classList.contains('collapsed') === true,
    null,
    { timeout: 5000 }
  );

  await page.evaluate(() => localStorage.setItem('sidebarCollapsed', 'false'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForMenav(page);
  await waitForBodyLoaded(page);
}

async function runStorageFailureContract(browser, baseUrl) {
  const context = await browser.newContext();
  await context.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Storage blocked', 'SecurityError');
      },
    });
  });

  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  try {
    await openPage(page, baseUrl, '/');
    await waitForBodyLoaded(page);

    const initialState = await page.evaluate(() => ({
      activePageId: document.querySelector('.page.active')?.id || '',
      activeNavId: document.querySelector('.nav-item.active')?.getAttribute('data-page') || '',
      bodyLoaded: document.body.classList.contains('loaded'),
    }));
    assert.equal(initialState.bodyLoaded, true, '存储不可用时运行时仍应完成初始化');
    assert.ok(initialState.activePageId);
    assert.equal(initialState.activePageId, initialState.activeNavId);

    const targetPageId = await page.evaluate(() => {
      const currentPageId =
        document.querySelector('.nav-item.active')?.getAttribute('data-page') || '';
      const next = Array.from(document.querySelectorAll('.nav-item[data-page]')).find(
        (item) => item.getAttribute('data-page') !== currentPageId
      );
      if (!next) return '';
      const pageId = next.getAttribute('data-page') || '';
      next.click();
      return pageId;
    });

    if (targetPageId) await waitForRouteState(page, { pageId: targetPageId });
    assert.deepEqual(pageErrors, [], '存储不可用时不应产生未捕获异常');
    assert.deepEqual(consoleErrors, [], '存储不可用时不应输出控制台错误');
  } finally {
    await context.close();
  }
}

function waitWithTimeout(promise, label, timeoutMs = 5000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(label + ' 超时')), timeoutMs);
    }),
  ]);
}

async function runPinyinLazyContract(browser, baseUrl) {
  // 首次加载失败后再次聚焦应重试并恢复拼音搜索
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    let requests = 0;
    let resolveFirst;
    let resolveSecond;
    const firstRequest = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const secondRequest = new Promise((resolve) => {
      resolveSecond = resolve;
    });
    await page.route('**/pinyin-match.js*', async (route) => {
      requests += 1;
      if (requests === 1) {
        resolveFirst();
        await route.fulfill({ status: 404, body: 'not found' });
        return;
      }
      if (requests === 2) resolveSecond();
      await route.continue();
    });

    try {
      await openPage(page, baseUrl, '/');
      assert.equal(await page.evaluate(() => typeof window.PinyinMatch), 'undefined');
      await page.focus('#search');
      await waitWithTimeout(firstRequest, '首次拼音脚本请求');
      await page.waitForTimeout(150);
      assert.equal(requests, 1, '首次聚焦应尝试加载拼音脚本');
      assert.equal(
        await page.evaluate(() => typeof window.PinyinMatch),
        'undefined',
        '首次加载失败后不应注入 PinyinMatch'
      );

      await page.evaluate(() => {
        const input = document.getElementById('search');
        input.blur();
        input.focus();
      });
      await waitWithTimeout(secondRequest, '失败后重试拼音脚本请求');
      await page.waitForFunction(
        () => window.PinyinMatch && typeof window.PinyinMatch.match === 'function',
        null,
        { timeout: 5000 }
      );
      assert.equal(requests, 2, '首次失败后再次聚焦应重新请求');
      await page.fill('#search', 'zhihu');
      await page.waitForTimeout(500);
      const cards = await page.evaluate(() =>
        [...document.querySelectorAll('#search-results .site-card')].map((node) =>
          node.textContent.trim()
        )
      );
      assert.ok(
        cards.some((text) => text.includes('知乎')),
        '重试成功后拼音搜索应可用：' + JSON.stringify(cards)
      );
    } finally {
      await context.close();
    }
  }

  // 加载中的多个事件只触发一次请求，加载完成后自动重跑当前搜索
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    let requests = 0;
    let releasePinyin;
    const pinyinGate = new Promise((resolve) => {
      releasePinyin = resolve;
    });
    await page.route('**/pinyin-match.js*', async (route) => {
      requests += 1;
      await pinyinGate;
      await route.continue();
    });

    try {
      await openPage(page, baseUrl, '/');
      await page.focus('#search');
      await page.fill('#search', 'zhihu');
      await page.evaluate(() => {
        const input = document.getElementById('search');
        const box = document.querySelector('.search-box');
        input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        box?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        box?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      });
      await page.waitForTimeout(150);
      assert.equal(requests, 1, '加载中的多个聚焦/点击事件只应触发一次请求');
      const beforeLoad = await page.evaluate(() => ({
        pinyin: typeof window.PinyinMatch,
        cards: [...document.querySelectorAll('#search-results .site-card')].map((node) =>
          node.textContent.trim()
        ),
      }));
      assert.equal(beforeLoad.pinyin, 'undefined');
      assert.ok(
        !beforeLoad.cards.some((text) => text.includes('知乎')),
        '脚本加载完成前不应出现拼音结果'
      );

      releasePinyin();
      await page.waitForFunction(
        () => window.PinyinMatch && typeof window.PinyinMatch.match === 'function',
        null,
        { timeout: 5000 }
      );
      await page.waitForTimeout(500);
      const afterLoad = await page.evaluate(() =>
        [...document.querySelectorAll('#search-results .site-card')].map((node) =>
          node.textContent.trim()
        )
      );
      assert.ok(
        afterLoad.some((text) => text.includes('知乎')),
        '加载完成后应重跑当前搜索并出现拼音结果：' + JSON.stringify(afterLoad)
      );
    } finally {
      await context.close();
    }
  }
}

function normalizeFontFamily(value) {
  return String(value || '')
    .replace(/^["']|["']$/g, '')
    .trim();
}

function isExternalFontUrl(url) {
  if (/fonts\.googleapis\.com|fonts\.gstatic\.com|fontsapi\.zeoseven\.com/i.test(url)) return true;
  if (/\.(?:woff2?|ttf|otf)(?:[?#]|$)/i.test(url)) return true;
  try {
    return /font|wenkai|zeoseven/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

async function getPlatformFontsForSelector(context, page, selector) {
  const client = await context.newCDPSession(page);
  try {
    await client.send('DOM.enable');
    await client.send('CSS.enable');
    const { root } = await client.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    assert.ok(nodeId, `未找到用于字体检查的元素：${selector}`);
    const { fonts } = await client.send('CSS.getPlatformFontsForNode', { nodeId });
    return fonts;
  } finally {
    await client.detach().catch(() => {});
  }
}

async function runFontPageContract(browser, pageUrl, expectedAssetBase) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const blockedExternal = [];
  const fontResponses = [];
  const pageErrors = [];

  page.on('pageerror', (error) => pageErrors.push(error.message));
  await context.route('**/*', (route) => {
    const requestUrl = route.request().url();
    if (!requestUrl.startsWith(new URL(pageUrl).origin)) {
      blockedExternal.push(requestUrl);
      return route.abort();
    }
    return route.continue();
  });
  page.on('response', (response) => {
    if (response.url().includes('/assets/fonts/wenkai/')) {
      fontResponses.push({
        url: response.url(),
        status: response.status(),
        contentType: response.headers()['content-type'] || '',
      });
    }
  });

  try {
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
    await waitForMenav(page);
    await waitForBodyLoaded(page);
    const fontState = await page.evaluate(async () => {
      await document.fonts.ready;
      return {
        loaded: [...document.fonts]
          .filter((face) => face.status === 'loaded')
          .map((face) => ({ family: face.family, weight: face.weight })),
        bodyFont: getComputedStyle(document.body).fontFamily,
        bodyWeight: getComputedStyle(document.body).fontWeight,
      };
    });

    const blockedFontRequests = blockedExternal.filter(isExternalFontUrl);
    assert.deepEqual(
      blockedFontRequests,
      [],
      `不应发起外部字体请求：${JSON.stringify(blockedFontRequests)}`
    );

    assert.ok(fontResponses.length > 0, '应请求本地文楷字体资源');
    fontResponses.forEach((response) => {
      assert.ok(
        response.url.startsWith(expectedAssetBase),
        `字体资源应来自当前站点路径：${response.url}`
      );
      assert.equal(response.status, 200, `字体资源响应应为 200：${response.url}`);
    });
    const cssResponses = fontResponses.filter((response) => response.url.endsWith('/style.css'));
    assert.ok(cssResponses.length > 0, '应加载本地文楷样式表');
    cssResponses.forEach((response) => {
      assert.match(
        response.contentType,
        /^text\/css/,
        `样式表 MIME 应为 text/css：${response.url}`
      );
    });
    const woff2Responses = fontResponses.filter((response) => response.url.endsWith('.woff2'));
    assert.ok(woff2Responses.length > 0, '应请求文楷 woff2 分片');
    woff2Responses.forEach((response) => {
      assert.equal(
        response.contentType,
        'font/woff2',
        `字体 MIME 应为 font/woff2：${response.url}`
      );
    });

    const wenkaiFaces = fontState.loaded.filter(
      (face) => normalizeFontFamily(face.family) === 'LXGW WenKai'
    );
    assert.ok(
      wenkaiFaces.some((face) => face.weight === '400' || face.weight === 'normal'),
      'document.fonts.ready 后应加载 400 字重文楷 FontFace：' + JSON.stringify(wenkaiFaces)
    );
    assert.ok(
      wenkaiFaces.some((face) => face.weight === '700'),
      '粗体中文应加载 700 字重文楷 FontFace：' + JSON.stringify(wenkaiFaces)
    );
    assert.match(fontState.bodyFont, /LXGW WenKai/);
    assert.match(fontState.bodyFont, /system-ui/);
    assert.match(fontState.bodyFont, /sans-serif/);

    const categoryFonts = await getPlatformFontsForSelector(
      context,
      page,
      '.page.active .category-header h2'
    );
    assert.ok(
      categoryFonts.some(
        (font) => normalizeFontFamily(font.familyName) === 'LXGW WenKai' && font.isCustomFont
      ),
      '分类中文标题应实际使用文楷粗体：' + JSON.stringify(categoryFonts)
    );
    const descriptionFonts = await getPlatformFontsForSelector(
      context,
      page,
      '.page.active .site-card-content p'
    );
    assert.ok(
      descriptionFonts.some(
        (font) => normalizeFontFamily(font.familyName) === 'LXGW WenKai' && font.isCustomFont
      ),
      '中文站点描述应实际使用文楷：' + JSON.stringify(descriptionFonts)
    );
    assert.deepEqual(pageErrors, [], '字体加载不应产生未捕获异常');
  } finally {
    await context.close();
  }
}

async function runFontsContract(browser, baseUrl, distDir) {
  await runFontPageContract(browser, `${baseUrl}/`, `${baseUrl}/assets/fonts/wenkai/`);

  const subpathRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-subpath-'));
  const subpathDir = path.join(subpathRoot, 'menav');
  fs.cpSync(distDir, subpathDir, { recursive: true });
  const { server, port } = await startServer({
    rootDir: subpathRoot,
    host: '127.0.0.1',
    port: 0,
    strictPort: true,
  });
  try {
    const subpathUrl = `http://127.0.0.1:${port}/menav/`;
    await runFontPageContract(
      browser,
      subpathUrl,
      `http://127.0.0.1:${port}/menav/assets/fonts/wenkai/`
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(subpathRoot, { recursive: true, force: true });
  }

  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  let blockedFontRequests = 0;
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await context.route('**/*', (route) => {
    const requestUrl = route.request().url();
    if (!requestUrl.startsWith(baseUrl)) return route.abort();
    if (requestUrl.includes('/assets/fonts/wenkai/')) {
      blockedFontRequests += 1;
      return route.abort();
    }
    return route.continue();
  });
  try {
    await openPage(page, baseUrl, '/');
    await waitForBodyLoaded(page);
    const fallbackState = await page.evaluate(async () => {
      await document.fonts.ready;
      const wenkaiFaces = [...document.fonts].filter(
        (face) => face.family.replace(/^["']|["']$/g, '').trim() === 'LXGW WenKai'
      );
      const sample = document.querySelector('.page.active .site-card-content p');
      const rect = sample ? sample.getBoundingClientRect() : null;
      return {
        loadedWenkai: wenkaiFaces.filter((face) => face.status === 'loaded').length,
        bodyFont: getComputedStyle(document.body).fontFamily,
        sampleText: sample ? sample.textContent.trim() : '',
        sampleVisible: Boolean(
          sample &&
          rect &&
          rect.width > 0 &&
          rect.height > 0 &&
          getComputedStyle(sample).visibility === 'visible'
        ),
      };
    });
    assert.ok(blockedFontRequests > 0, '应实际拦截文楷资源请求以模拟字体失效');
    assert.equal(fallbackState.loadedWenkai, 0, '字体失效时不应有已加载的文楷 FontFace');
    assert.match(fallbackState.bodyFont, /LXGW WenKai/);
    assert.match(fallbackState.bodyFont, /system-ui/);
    assert.match(fallbackState.bodyFont, /sans-serif/);
    assert.ok(fallbackState.sampleText, '页面应保留站点描述文本');
    assert.equal(fallbackState.sampleVisible, true, '字体失效时中文文本仍应可见');

    const fallbackFonts = await getPlatformFontsForSelector(
      context,
      page,
      '.page.active .site-card-content p'
    );
    assert.ok(fallbackFonts.length > 0, '回退时应实际渲染系统字体');
    assert.ok(
      fallbackFonts.every((font) => normalizeFontFamily(font.familyName) !== 'LXGW WenKai'),
      '字体失效时应回退到可读系统字体：' + JSON.stringify(fallbackFonts)
    );
    assert.deepEqual(pageErrors, [], '字体失效时不应产生未捕获异常');
  } finally {
    await context.close();
  }
}

function makeSearchIndexPayload(items) {
  return JSON.stringify({
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    items,
  });
}

function makeSearchIndexItem({ pageId = 'common', title, description = '' }) {
  return {
    pageId,
    title,
    description,
    url: `https://example.com/${encodeURIComponent(title)}`,
    icon: 'fas fa-link',
    type: 'site',
    searchText: `${title} ${description}`.trim().toLowerCase(),
  };
}

async function runSearchRankingContract(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const items = [];
  for (let i = 1; i <= 2999; i += 1) {
    const suffix = String(i).padStart(4, '0');
    items.push(
      makeSearchIndexItem({
        pageId: i % 2 === 0 ? 'projects' : 'common',
        title: `文档工具 ${suffix}`,
        description: '文档工具集合',
      })
    );
  }
  items.push(makeSearchIndexItem({ pageId: 'articles', title: '文档', description: '精确匹配' }));

  await page.route('**/search-index.json*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: makeSearchIndexPayload(items),
    })
  );

  try {
    await openPage(page, baseUrl, '/');
    await page.fill('#search', '文档');
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .site-card').length === 200,
      null,
      { timeout: 10000 }
    );

    const state = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('#search-results .site-card')];
      const visibleSections = [...document.querySelectorAll('#search-results .search-section')]
        .filter((section) => section.style.display === 'block')
        .map((section) => section.getAttribute('data-section'));
      const subtitle = document.querySelector('#search-results .subtitle');
      return {
        firstCardName: cards[0]?.getAttribute('data-name') || '',
        firstCardSection: cards[0]?.closest('.search-section')?.getAttribute('data-section') || '',
        cardCount: cards.length,
        allMatch: cards.every((card) => (card.getAttribute('data-name') || '').includes('文档')),
        visibleSections,
        subtitleText: subtitle?.textContent || '',
        subtitleRole: subtitle?.getAttribute('role') || '',
        subtitleLive: subtitle?.getAttribute('aria-live') || '',
        resultsActive:
          document.querySelector('#search-results')?.classList.contains('active') || false,
      };
    });

    assert.equal(state.firstCardName, '文档', '精确项应排首位');
    assert.equal(state.firstCardSection, 'articles', '最佳匹配所在分组应先显示');
    assert.equal(state.cardCount, 200, '只应创建前 200 张卡片');
    assert.equal(state.allMatch, true);
    assert.equal(state.visibleSections[0], 'articles', '分组顺序不应打乱最佳结果');
    assert.ok(
      state.visibleSections.includes('common') && state.visibleSections.includes('projects'),
      '结果应跨页面分组'
    );
    assert.match(state.subtitleText, /共找到 3,000 条，先显示 200 条/);
    assert.equal(state.subtitleRole, 'status');
    assert.equal(state.subtitleLive, 'polite');
    assert.equal(state.resultsActive, true);
  } finally {
    await context.close();
  }
}

async function runSearchIndexRetryContract(browser, baseUrl) {
  const payload = makeSearchIndexPayload([
    makeSearchIndexItem({ title: '知乎', description: '中文问答' }),
    makeSearchIndexItem({ title: '文档工具', description: '办公文档' }),
  ]);

  // 首次 503 后输入新词，再次请求成功并展示最新查询
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    let requests = 0;
    await page.route('**/search-index.json*', async (route) => {
      requests += 1;
      if (requests === 1) {
        await route.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: payload });
    });

    try {
      await openPage(page, baseUrl, '/');
      await page.fill('#search', '知乎');
      await page.waitForFunction(
        () =>
          (document.querySelector('#search-results .subtitle')?.textContent || '').includes(
            '搜索索引加载失败'
          ),
        null,
        { timeout: 10000 }
      );
      assert.equal(requests, 1, '失败后不应自动重入请求');
      const failedState = await page.evaluate(() => ({
        subtitle: document.querySelector('#search-results .subtitle')?.textContent || '',
        retryHidden: document.querySelector('.search-retry-btn')?.hidden ?? true,
        cards: document.querySelectorAll('#search-results .site-card').length,
      }));
      assert.match(failedState.subtitle, /搜索索引加载失败/);
      assert.equal(failedState.retryHidden, false, '失败后应显示重试按钮');
      assert.equal(failedState.cards, 0);

      await page.fill('#search', '文档');
      await page.waitForFunction(
        () => document.querySelectorAll('#search-results .site-card').length === 1,
        null,
        { timeout: 10000 }
      );
      assert.equal(requests, 2, '新搜索词应触发再次请求');
      const recovered = await page.evaluate(() => ({
        name: document.querySelector('#search-results .site-card')?.getAttribute('data-name') || '',
        subtitle: document.querySelector('#search-results .subtitle')?.textContent || '',
        retryHidden: document.querySelector('.search-retry-btn')?.hidden ?? true,
      }));
      assert.equal(recovered.name, '文档工具');
      assert.match(recovered.subtitle, /共找到 1 条匹配项/);
      assert.equal(recovered.retryHidden, true);
    } finally {
      await context.close();
    }
  }

  // 失败后点击重试按钮，回放最新查询
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    let requests = 0;
    await page.route('**/search-index.json*', async (route) => {
      requests += 1;
      if (requests === 1) {
        await route.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: payload });
    });

    try {
      await openPage(page, baseUrl, '/');
      await page.fill('#search', '知乎');
      await page.waitForFunction(
        () =>
          (document.querySelector('#search-results .subtitle')?.textContent || '').includes(
            '搜索索引加载失败'
          ),
        null,
        { timeout: 10000 }
      );
      await page.click('.search-retry-btn');
      await page.waitForFunction(
        () => document.querySelectorAll('#search-results .site-card').length === 1,
        null,
        { timeout: 10000 }
      );
      const recovered = await page.evaluate(() => ({
        name: document.querySelector('#search-results .site-card')?.getAttribute('data-name') || '',
        subtitle: document.querySelector('#search-results .subtitle')?.textContent || '',
      }));
      assert.equal(requests, 2, '点击重试按钮应再次请求');
      assert.equal(recovered.name, '知乎');
      assert.match(recovered.subtitle, /共找到 1 条匹配项/);
    } finally {
      await context.close();
    }
  }
}

async function runSearchStaleQueryContract(browser, baseUrl) {
  const payload = makeSearchIndexPayload([
    makeSearchIndexItem({ title: '工具甲' }),
    makeSearchIndexItem({ title: '工具乙' }),
  ]);

  function createGatedRoute() {
    let releaseGate;
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    let requests = 0;
    const handler = async (route) => {
      requests += 1;
      await gate;
      await route.fulfill({ status: 200, contentType: 'application/json', body: payload });
    };
    return {
      handler,
      release: () => releaseGate(),
      getRequests: () => requests,
    };
  }

  // 加载中连续输入，只回放最新非空查询并共用请求
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const gated = createGatedRoute();
    await page.route('**/search-index.json*', gated.handler);

    try {
      await openPage(page, baseUrl, '/');
      await page.fill('#search', '工具甲');
      await page.waitForFunction(
        () =>
          (document.querySelector('#search-results .subtitle')?.textContent || '').includes(
            '搜索索引加载中'
          ),
        null,
        { timeout: 10000 }
      );
      assert.equal(gated.getRequests(), 1);
      await page.fill('#search', '工具乙');
      await page.waitForTimeout(400);
      assert.equal(gated.getRequests(), 1, '加载中应共用进行中的请求');

      gated.release();
      await page.waitForFunction(
        () => document.querySelectorAll('#search-results .site-card').length === 1,
        null,
        { timeout: 10000 }
      );
      const state = await page.evaluate(() => ({
        name: document.querySelector('#search-results .site-card')?.getAttribute('data-name') || '',
        input: document.getElementById('search')?.value || '',
        subtitle: document.querySelector('#search-results .subtitle')?.textContent || '',
      }));
      assert.equal(state.name, '工具乙', '加载完成后只回放最新查询');
      assert.equal(state.input, '工具乙');
      assert.match(state.subtitle, /共找到 1 条匹配项/);
      assert.equal(gated.getRequests(), 1);
    } finally {
      await context.close();
    }
  }

  // 清空输入后丢弃加载中的过期结果
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const gated = createGatedRoute();
    await page.route('**/search-index.json*', gated.handler);

    try {
      await openPage(page, baseUrl, '/');
      await page.fill('#search', '工具');
      await page.waitForFunction(
        () =>
          (document.querySelector('#search-results .subtitle')?.textContent || '').includes(
            '搜索索引加载中'
          ),
        null,
        { timeout: 10000 }
      );
      await page.fill('#search', '');
      gated.release();
      await page.waitForTimeout(400);
      const state = await page.evaluate(() => ({
        resultsActive:
          document.querySelector('#search-results')?.classList.contains('active') || false,
        cards: document.querySelectorAll('#search-results .site-card').length,
      }));
      assert.equal(state.resultsActive, false, '清空后不应展示过期结果');
      assert.equal(state.cards, 0);
    } finally {
      await context.close();
    }
  }

  // 切页后丢弃加载中的过期结果
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const gated = createGatedRoute();
    await page.route('**/search-index.json*', gated.handler);

    try {
      await openPage(page, baseUrl, '/');
      await page.fill('#search', '工具');
      await page.waitForFunction(
        () =>
          (document.querySelector('#search-results .subtitle')?.textContent || '').includes(
            '搜索索引加载中'
          ),
        null,
        { timeout: 10000 }
      );
      await page.evaluate(() => {
        document.querySelector('.nav-item[data-page="projects"]')?.click();
      });
      await waitForRouteState(page, { pageId: 'projects' });
      gated.release();
      await page.waitForTimeout(400);
      const state = await page.evaluate(() => ({
        activePageId: document.querySelector('.page.active')?.id || '',
        resultsActive:
          document.querySelector('#search-results')?.classList.contains('active') || false,
        cards: document.querySelectorAll('#search-results .site-card').length,
      }));
      assert.equal(state.activePageId, 'projects');
      assert.equal(state.resultsActive, false, '切页后不应展示过期结果');
      assert.equal(state.cards, 0);
    } finally {
      await context.close();
    }
  }

  // 切引擎后丢弃加载中的过期结果
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const gated = createGatedRoute();
    await page.route('**/search-index.json*', gated.handler);

    try {
      await openPage(page, baseUrl, '/');
      await page.fill('#search', '工具');
      await page.waitForFunction(
        () =>
          (document.querySelector('#search-results .subtitle')?.textContent || '').includes(
            '搜索索引加载中'
          ),
        null,
        { timeout: 10000 }
      );
      await page.evaluate(() => {
        document.querySelector('.search-engine-option[data-engine="google"]')?.click();
      });
      gated.release();
      await page.waitForTimeout(400);
      const state = await page.evaluate(() => ({
        resultsActive:
          document.querySelector('#search-results')?.classList.contains('active') || false,
        cards: document.querySelectorAll('#search-results .site-card').length,
        engine: localStorage.getItem('searchEngine') || '',
      }));
      assert.equal(state.engine, 'google');
      assert.equal(state.resultsActive, false, '切引擎后不应展示过期结果');
      assert.equal(state.cards, 0);
    } finally {
      await context.close();
    }
  }
}

async function runSearchHighlightContract(browser, baseUrl) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const xssTitle = '文档 <img src=x onerror="window.__searchXss=1"> 工具';
  const xssDescription = '<b>描述</b>';
  const payload = makeSearchIndexPayload([
    makeSearchIndexItem({ title: xssTitle, description: xssDescription }),
  ]);
  await page.route('**/search-index.json*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: payload })
  );

  try {
    await openPage(page, baseUrl, '/');
    await page.fill('#search', '文档');
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .site-card').length === 1,
      null,
      { timeout: 10000 }
    );

    const highlighted = await page.evaluate(() => {
      const card = document.querySelector('#search-results .site-card');
      const title = card?.querySelector('h3') || null;
      const description = card?.querySelector('p') || null;
      return {
        titleText: title?.textContent || '',
        titleHasInjected: Boolean(title?.querySelector('img, b, script')),
        descriptionText: description?.textContent || '',
        descriptionHasInjected: Boolean(description?.querySelector('b, img, script')),
        highlightText: title?.querySelector('.highlight')?.textContent || '',
        xss: window.__searchXss,
      };
    });
    assert.equal(highlighted.titleText, xssTitle, '标题应保持纯文本');
    assert.equal(highlighted.titleHasInjected, false, '标题不应注入 HTML 元素');
    assert.equal(highlighted.descriptionText, xssDescription, '描述应保持纯文本');
    assert.equal(highlighted.descriptionHasInjected, false, '描述不应注入 HTML 元素');
    assert.equal(highlighted.highlightText, '文档');
    assert.equal(highlighted.xss, undefined, '标题中的脚本不应执行');

    await page.fill('#search', '不存在的匹配词');
    await page.waitForFunction(
      () =>
        (document.querySelector('#search-results .subtitle')?.textContent || '') ===
        '未找到匹配的结果',
      null,
      { timeout: 10000 }
    );
    const noMatch = await page.evaluate(() => ({
      cards: document.querySelectorAll('#search-results .site-card').length,
      hasResults: document.querySelector('.search-box')?.classList.contains('has-results') || false,
      noResults: document.querySelector('.search-box')?.classList.contains('no-results') || false,
      subtitleRole: document.querySelector('#search-results .subtitle')?.getAttribute('role') || '',
      subtitleLive:
        document.querySelector('#search-results .subtitle')?.getAttribute('aria-live') || '',
    }));
    assert.equal(noMatch.cards, 0);
    assert.equal(noMatch.hasResults, false);
    assert.equal(noMatch.noResults, true);
    assert.equal(noMatch.subtitleRole, 'status');
    assert.equal(noMatch.subtitleLive, 'polite');
  } finally {
    await context.close();
  }
}

async function runSearchKeyboardContract(browser, baseUrl) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await openPage(page, baseUrl, '/');
    await page.focus('.search-engine-toggle');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => document.querySelector('.search-engine-dropdown')?.classList.contains('active'),
      null,
      { timeout: 10000 }
    );
    assert.equal(
      await page.evaluate(
        () => document.querySelector('.search-engine-toggle')?.getAttribute('aria-expanded') || ''
      ),
      'true'
    );

    await page.keyboard.press('ArrowDown');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-engine') || ''),
      'local'
    );
    await page.keyboard.press('ArrowDown');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-engine') || ''),
      'google'
    );
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => (document.querySelector('.search-engine-label')?.textContent || '') === 'Google',
      null,
      { timeout: 10000 }
    );
    const selected = await page.evaluate(() => ({
      engine: localStorage.getItem('searchEngine') || '',
      expanded:
        document.querySelector('.search-engine-toggle')?.getAttribute('aria-expanded') || '',
      focusReturned: document.activeElement?.classList.contains('search-engine-toggle') || false,
      activeOption:
        document.querySelector('.search-engine-option.active')?.getAttribute('data-engine') || '',
    }));
    assert.equal(selected.engine, 'google');
    assert.equal(selected.expanded, 'false');
    assert.equal(selected.focusReturned, true, '选择后焦点应回到引擎按钮');
    assert.equal(selected.activeOption, 'google');

    await page.keyboard.press('Control+k');
    assert.equal(await page.evaluate(() => document.activeElement?.id || ''), 'search');

    await page.evaluate(() => {
      document.querySelector('.search-engine-option[data-engine="local"]')?.click();
    });
    await page.waitForFunction(
      () => (document.querySelector('.search-engine-label')?.textContent || '') === '本地',
      null,
      { timeout: 10000 }
    );
    await page.fill('#search', '知乎');
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .site-card').length > 0,
      null,
      { timeout: 10000 }
    );
    const cardFocus = await page.evaluate(() => {
      const card = document.querySelector('#search-results .site-card');
      if (!(card instanceof HTMLElement)) return { available: false, focused: false, href: '' };
      card.focus();
      return {
        available: true,
        focused: document.activeElement === card,
        href: card.getAttribute('href') || '',
      };
    });
    assert.equal(cardFocus.available, true);
    assert.equal(cardFocus.focused, true, '结果卡片应可键盘聚焦');
    assert.ok(cardFocus.href);
  } finally {
    await context.close();
  }
}

function parseCssColor(input) {
  const rgba = parseRgba(input);
  if (rgba) return rgba;
  const hex = String(input || '')
    .trim()
    .match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!hex) return null;
  const value = hex[1].length === 3 ? hex[1].replace(/(.)/g, '$1$1') : hex[1];
  return {
    r: parseInt(value.slice(0, 2), 16),
    g: parseInt(value.slice(2, 4), 16),
    b: parseInt(value.slice(4, 6), 16),
    a: 1,
  };
}

function relativeLuminance(color) {
  const channels = [color.r, color.g, color.b].map((value) => {
    const normalized = value / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(foreground, background) {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

async function assertNoHorizontalOverflow(page, label) {
  const state = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  assert.ok(
    state.docScrollWidth <= state.innerWidth + 1 && state.bodyScrollWidth <= state.innerWidth + 1,
    `${label} 不应横向溢出：${JSON.stringify(state)}`
  );
}

async function runMobileHomeContract(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();

  try {
    await openPage(page, baseUrl, '/');
    await waitForBodyLoaded(page);

    const firstScreen = await page.evaluate(() => {
      const rect = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const box = element.getBoundingClientRect();
        return {
          top: box.top,
          bottom: box.bottom,
          left: box.left,
          right: box.right,
          width: box.width,
          height: box.height,
        };
      };
      const style = (selector) => {
        const element = document.querySelector(selector);
        return element ? getComputedStyle(element) : null;
      };
      const order = ['.dashboard-welcome', '.page.active .category'];
      const allNodes = Array.from(document.querySelectorAll('*'));
      const cards = Array.from(document.querySelectorAll('.page.active .category .site-card'))
        .slice(0, 2)
        .map((element) => {
          const box = element.getBoundingClientRect();
          return {
            name: element.getAttribute('data-name') || '',
            href: element.getAttribute('href') || '',
            top: box.top,
            bottom: box.bottom,
          };
        });

      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        search: rect('.search-container'),
        searchInput: rect('#search'),
        hintDisplay: style('.search-shortcut-hint')?.display || '',
        welcome: rect('.dashboard-welcome'),
        welcomeTitleFontSize: parseFloat(style('.welcome-title')?.fontSize || '0'),
        clockCard: Boolean(document.querySelector('.dashboard-clock-card')),
        todoModule: Boolean(
          document.querySelector('.dashboard-stats, #todo-summary-toggle, #todo-panel, #todo-list')
        ),
        inlineClock: rect('#dashboard-clock'),
        inlineDate: rect('#dashboard-date'),
        mobileButtonsDisplay: style('.mobile-buttons')?.display || '',
        bottomNavDisplay: style('.bottom-nav')?.display || '',
        bottomNav: rect('.bottom-nav'),
        bottomNavItems: Array.from(document.querySelectorAll('.bottom-nav-item')).map((element) => {
          const box = element.getBoundingClientRect();
          return {
            page: element.getAttribute('data-page') || '',
            active: element.classList.contains('active'),
            height: box.height,
            width: box.width,
          };
        }),
        firstCategoryName:
          document.querySelector('.page.active .category')?.getAttribute('data-name') || '',
        firstCategory: rect('.page.active .category'),
        cards,
        domOrder: order.map((selector) => {
          const element = document.querySelector(selector);
          return element ? allNodes.indexOf(element) : -1;
        }),
        orderTops: order.map((selector) => rect(selector)?.top ?? -1),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });

    assert.ok(
      firstScreen.search &&
        firstScreen.search.top >= 0 &&
        firstScreen.search.bottom <= firstScreen.viewport.height &&
        firstScreen.search.width > 0,
      '390×844 首屏应可见搜索框'
    );
    assert.ok(firstScreen.searchInput && firstScreen.searchInput.width > 0);
    assert.equal(firstScreen.hintDisplay, 'none', '触屏应隐藏 Ctrl+K 视觉提示');
    assert.equal(firstScreen.clockCard, false, '不应再渲染独立时间卡片');
    assert.equal(firstScreen.todoModule, false, '待办模块及操作入口应移除');
    assert.ok(firstScreen.inlineClock && firstScreen.inlineClock.width > 0, '时间应并入标题区域');
    assert.ok(firstScreen.inlineDate && firstScreen.inlineDate.width > 0, '日期应并入标题区域');
    assert.ok(firstScreen.welcomeTitleFontSize <= 28, '移动端标题应缩小');
    assert.equal(firstScreen.mobileButtonsDisplay, 'none', '手机顶部菜单按钮应由底部 TAB 取代');
    assert.equal(firstScreen.bottomNavDisplay, 'flex', '手机应显示底部悬浮 TAB');
    assert.equal(firstScreen.bottomNavItems.length, 5, '底部 TAB 应复用当前导航项');
    assert.equal(
      firstScreen.bottomNavItems.filter((item) => item.active).length,
      1,
      '底部 TAB 当前页应且仅应高亮一项'
    );
    assert.equal(
      firstScreen.bottomNavItems.find((item) => item.active)?.page,
      'common',
      '底部 TAB 初始应高亮常用页'
    );
    assert.ok(
      firstScreen.bottomNavItems.every((item) => item.height >= 44),
      '底部 TAB 触控高度应不小于 44px'
    );
    assert.ok(
      firstScreen.bottomNav &&
        firstScreen.bottomNav.bottom <= firstScreen.viewport.height &&
        firstScreen.bottomNav.top > firstScreen.viewport.height - 140,
      '底部 TAB 应位于手机视口底部并预留安全区'
    );
    assert.equal(firstScreen.firstCategoryName, '置顶', '首页首个分类应为置顶');
    assert.ok(firstScreen.cards.length >= 2, '置顶分类应至少有一行卡片');
    assert.ok(
      firstScreen.cards.every(
        (card) =>
          card.bottom <= firstScreen.viewport.height && card.top >= firstScreen.search.bottom
      ),
      '置顶首行应完整出现在首屏：' + JSON.stringify(firstScreen.cards)
    );
    assert.ok(
      firstScreen.cards[0].top < 420,
      '置顶首项应位于首屏靠上位置：' + firstScreen.cards[0].top
    );
    assert.match(firstScreen.cards[0].href, /^https?:\/\//, '直达链接应有有效地址');
    assert.ok(
      firstScreen.domOrder.every(
        (value, index) => index === 0 || value > firstScreen.domOrder[index - 1]
      ),
      'DOM 顺序应递增：' + JSON.stringify(firstScreen.domOrder)
    );
    assert.ok(
      firstScreen.orderTops.every(
        (value, index) => index === 0 || value >= firstScreen.orderTops[index - 1]
      ),
      '视觉顺序应与 DOM 顺序一致：' + JSON.stringify(firstScreen.orderTops)
    );
    assert.ok(firstScreen.scrollWidth <= firstScreen.innerWidth, '390 宽不应横向溢出');

    // 待办模块移除后，既有浏览器数据保持原样且不渲染任何待办入口
    await page.evaluate(() => {
      localStorage.setItem(
        'menav_todos_v1',
        JSON.stringify([
          { text: '保留任务', done: false },
          { text: '已完成任务', done: true },
        ])
      );
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForMenav(page);
    await waitForBodyLoaded(page);
    assert.equal(
      await page.evaluate(
        () => document.querySelector('.dashboard-stats, #todo-summary-toggle, #todo-list') !== null
      ),
      false,
      '页面不应再渲染待办模块或操作入口'
    );
    assert.match(
      await page.evaluate(() => localStorage.getItem('menav_todos_v1') || ''),
      /保留任务/,
      '既有待办数据不应被清空'
    );

    // 触屏隐藏提示但实体键盘仍可调用 Ctrl+K
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Control+k');
    assert.equal(
      await page.evaluate(() => document.activeElement?.id || ''),
      'search',
      '实体键盘 Ctrl+K 仍应聚焦搜索'
    );

    // 搜索引擎菜单：Escape 关闭并把焦点还给按钮
    await page.focus('.search-engine-toggle');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => document.querySelector('.search-engine-dropdown')?.classList.contains('active'),
      null,
      { timeout: 5000 }
    );
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () => !document.querySelector('.search-engine-dropdown')?.classList.contains('active'),
      null,
      { timeout: 5000 }
    );
    assert.equal(
      await page.evaluate(
        () => document.activeElement?.classList.contains('search-engine-toggle') || false
      ),
      true,
      'Escape 关闭菜单后焦点应回到引擎按钮'
    );

    // 清空搜索回到首页
    await page.fill('#search', '知乎');
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .site-card').length > 0,
      null,
      { timeout: 10000 }
    );
    const searchSubtitle = await page.evaluate(() => {
      const subtitle = document.querySelector('#search-results .subtitle');
      return {
        role: subtitle?.getAttribute('role') || '',
        live: subtitle?.getAttribute('aria-live') || '',
      };
    });
    assert.equal(searchSubtitle.role, 'status');
    assert.equal(searchSubtitle.live, 'polite');
    await page.focus('#search');
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () => !document.querySelector('#search-results')?.classList.contains('active'),
      null,
      { timeout: 5000 }
    );
    assert.equal(await page.inputValue('#search'), '');
    assert.equal(
      await page.evaluate(() => document.querySelector('.page.active')?.id || ''),
      'common'
    );

    // 底部 TAB 路由、当前页高亮、前进后退与直达链接
    await page.click('.bottom-nav-item[data-page="projects"]');
    await waitForRouteState(page, { pageId: 'projects' });
    assert.equal(
      await page.evaluate(
        () => document.querySelector('.bottom-nav-item.active')?.getAttribute('data-page') || ''
      ),
      'projects',
      '底部 TAB 应高亮当前页'
    );
    await page.waitForTimeout(400);
    const indicatorState = await page.evaluate(() => {
      const indicator = document.querySelector('.bottom-nav-indicator');
      const active = document.querySelector('.bottom-nav-item.active');
      if (!indicator || !active) return null;
      const ir = indicator.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      return {
        left: Math.round(ir.left),
        activeLeft: Math.round(ar.left),
        width: Math.round(ir.width),
        activeWidth: Math.round(ar.width),
        ready: indicator.classList.contains('is-ready'),
      };
    });
    assert.ok(
      indicatorState &&
        indicatorState.ready &&
        Math.abs(indicatorState.left - indicatorState.activeLeft) <= 1 &&
        Math.abs(indicatorState.width - indicatorState.activeWidth) <= 1,
      '底部 TAB 指示块应滑到当前页：' + JSON.stringify(indicatorState)
    );
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await waitForRouteState(page, { pageId: 'common' });
    assert.equal(
      await page.evaluate(
        () => document.querySelector('.bottom-nav-item.active')?.getAttribute('data-page') || ''
      ),
      'common'
    );
    await page.goForward({ waitUntil: 'domcontentloaded' });
    await waitForRouteState(page, { pageId: 'projects' });

    // 底部 TAB 键盘操作
    await page.focus('.bottom-nav-item[data-page="common"]');
    await page.keyboard.press('Enter');
    await waitForRouteState(page, { pageId: 'common' });
    assert.equal(
      await page.evaluate(
        () => document.querySelector('.bottom-nav-item.active')?.getAttribute('data-page') || ''
      ),
      'common'
    );

    await openPage(page, baseUrl, '/?page=bookmarks');
    await waitForRouteState(page, { pageId: 'bookmarks' });
    const deepLink = await page.evaluate(() => ({
      activePageId: document.querySelector('.page.active')?.id || '',
      activeNavId: document.querySelector('.nav-item.active')?.getAttribute('data-page') || '',
      activeBottomNavId:
        document.querySelector('.bottom-nav-item.active')?.getAttribute('data-page') || '',
    }));
    assert.equal(deepLink.activePageId, 'bookmarks');
    assert.equal(deepLink.activeNavId, 'bookmarks');
    assert.equal(deepLink.activeBottomNavId, 'bookmarks');
    await assertNoHorizontalOverflow(page, '390 书签深链接');
  } finally {
    await context.close();
  }
}

async function runMobileResponsiveContract(browser, baseUrl) {
  const viewports = [
    { name: '320', width: 320, height: 568, mobile: true },
    { name: '375', width: 375, height: 667, mobile: true },
    { name: '390', width: 390, height: 844, mobile: true },
    { name: '430', width: 430, height: 932, mobile: true },
    { name: 'tablet-768', width: 768, height: 1024, mobile: true },
    { name: 'tablet-820', width: 820, height: 1180, mobile: false },
    { name: 'desktop-1280', width: 1280, height: 800, mobile: false },
  ];

  for (const viewport of viewports) {
    for (const theme of ['dark', 'light']) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        hasTouch: viewport.mobile,
        isMobile: viewport.mobile,
      });
      const page = await context.newPage();

      try {
        await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
        await page.evaluate((value) => localStorage.setItem('theme', value), theme);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForMenav(page);
        await waitForBodyLoaded(page);

        const state = await page.evaluate(() => {
          const style = (selector) => {
            const element = document.querySelector(selector);
            return element ? getComputedStyle(element) : null;
          };
          const tokens = getComputedStyle(document.documentElement);
          const rect = (selector) => {
            const element = document.querySelector(selector);
            if (!element) return null;
            const box = element.getBoundingClientRect();
            return { top: box.top, bottom: box.bottom, height: box.height, width: box.width };
          };
          return {
            innerWidth: window.innerWidth,
            docScrollWidth: document.documentElement.scrollWidth,
            bodyScrollWidth: document.body.scrollWidth,
            light: document.documentElement.classList.contains('light-theme'),
            search: rect('.search-container'),
            firstCard: rect('.page.active .category .site-card'),
            bottomNavDisplay: style('.bottom-nav')?.display || '',
            bottomNavHeight: rect('.bottom-nav')?.height || 0,
            bottomNavItemCount: document.querySelectorAll('.bottom-nav-item').length,
            sidebarDisplay: style('.sidebar')?.display || '',
            tokens: {
              textColor: tokens.getPropertyValue('--text-color').trim(),
              textMuted: tokens.getPropertyValue('--text-muted').trim(),
              textBright: tokens.getPropertyValue('--text-bright').trim(),
              accent: tokens.getPropertyValue('--accent-color').trim(),
              cardBg: tokens.getPropertyValue('--card-bg-gradient-1').trim(),
              bg: tokens.getPropertyValue('--bg-color').trim(),
            },
          };
        });

        const label = `${viewport.name} ${theme}`;
        assert.ok(
          state.docScrollWidth <= state.innerWidth + 1 &&
            state.bodyScrollWidth <= state.innerWidth + 1,
          `${label} 不应横向溢出：${JSON.stringify(state)}`
        );
        assert.ok(
          state.search && state.search.width > 0 && state.search.top >= 0,
          `${label} 搜索框应可见`
        );
        assert.equal(state.light, theme === 'light', `${label} 主题应生效`);

        const text = parseCssColor(state.tokens.textColor);
        const muted = parseCssColor(state.tokens.textMuted);
        const bright = parseCssColor(state.tokens.textBright);
        const accent = parseCssColor(state.tokens.accent);
        const cardBg = parseCssColor(state.tokens.cardBg);
        const bg = parseCssColor(state.tokens.bg);
        assert.ok(text && muted && bright && accent && cardBg && bg, `${label} 应能解析主题色`);
        assert.ok(contrastRatio(text, cardBg) >= 4.5, `${label} 正文对比度不足`);
        assert.ok(contrastRatio(muted, cardBg) >= 4.5, `${label} 次要文字对比度不足`);
        assert.ok(contrastRatio(muted, bg) >= 4.5, `${label} 背景次要文字对比度不足`);
        assert.ok(contrastRatio(bright, cardBg) >= 4.5, `${label} 标题对比度不足`);
        assert.ok(contrastRatio(accent, bg) >= 4.5, `${label} 强调色对比度不足`);

        if (viewport.width <= 768) {
          assert.equal(state.bottomNavDisplay, 'flex', `${label} 手机应显示底部悬浮 TAB`);
          assert.ok(state.bottomNavItemCount >= 5, `${label} 底部 TAB 应复用导航项`);
          assert.ok(state.bottomNavHeight >= 44, `${label} 底部 TAB 触控高度应足够`);
        } else {
          assert.equal(state.bottomNavDisplay, 'none', `${label} 桌面不应显示底部 TAB`);
          assert.notEqual(state.sidebarDisplay, 'none', `${label} 桌面侧栏应保留`);
        }

        if (viewport.width <= 430) {
          assert.ok(
            state.firstCard && state.firstCard.bottom <= viewport.height,
            `${label} 首屏应完整显示置顶首行`
          );
        }
        if (viewport.width === 390) {
          assert.ok(
            state.firstCard && state.firstCard.top < 420,
            `${label} 置顶首项应位于首屏靠上位置：${state.firstCard?.top}`
          );
        }
      } finally {
        await context.close();
      }
    }
  }
}

async function runPageHeaderContract(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  try {
    await openPage(page, baseUrl, '/?page=bookmarks');
    await waitForRouteState(page, { pageId: 'bookmarks' });

    const header = await page.evaluate(() => {
      const details = document.querySelector('.page.active .page-updated-inline');
      const summary = details?.querySelector('summary');
      const detail = details?.querySelector('.page-updated-detail');
      const time = detail?.querySelector('time');
      return {
        tag: details?.tagName || '',
        summaryText: summary?.textContent?.trim() || '',
        detailText: detail?.textContent?.trim() || '',
        timeText: time?.textContent?.trim() || '',
        timeDatetime: time?.getAttribute('datetime') || '',
        open: details?.hasAttribute('open') || false,
        headerText: document.querySelector('.page.active .welcome-section')?.textContent || '',
      };
    });

    assert.equal(header.tag, 'DETAILS', '更新时间应放在可展开详情中');
    assert.match(header.summaryText, /^更新于 \d{1,2} 月 \d{1,2} 日$/, '更新时间应为自然表达');
    assert.ok(
      !header.headerText.includes('update:') && !header.headerText.includes('from:'),
      '不应出现技术格式时间'
    );
    assert.match(header.detailText, /完整时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    assert.match(header.detailText, /来源：/);
    assert.match(header.timeText, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.ok(!Number.isNaN(Date.parse(header.timeDatetime)), 'time datetime 应为有效时间');
    assert.equal(header.open, false, '详情默认收起');

    await page.focus('.page.active .page-updated-inline > summary');
    await page.keyboard.press('Enter');
    assert.equal(
      await page.evaluate(
        () =>
          document.querySelector('.page.active .page-updated-inline')?.hasAttribute('open') || false
      ),
      true,
      '键盘可展开更新时间详情'
    );
    await page.keyboard.press('Enter');
    assert.equal(
      await page.evaluate(
        () =>
          document.querySelector('.page.active .page-updated-inline')?.hasAttribute('open') || false
      ),
      false
    );
  } finally {
    await context.close();
  }
}

async function runWeakNetworkCacheContract(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  let mode = 'ok';

  await page.route('**/search-index.json*', async (route) => {
    if (mode === 'fail') {
      await route.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' });
      return;
    }
    const items =
      mode === 'updated'
        ? [
            makeSearchIndexItem({ title: '知乎', description: '中文问答' }),
            makeSearchIndexItem({ title: '新条目', description: '更新' }),
          ]
        : [
            makeSearchIndexItem({ title: '知乎', description: '中文问答' }),
            makeSearchIndexItem({ title: '文档工具', description: '办公文档' }),
          ];
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: makeSearchIndexPayload(items),
    });
  });

  try {
    await openPage(page, baseUrl, '/');
    await page.fill('#search', '知乎');
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .site-card').length === 1,
      null,
      { timeout: 10000 }
    );
    const cacheKeys = await page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.includes('search_index_cache'))
    );
    assert.ok(cacheKeys.length > 0, '成功加载后应写入搜索索引缓存');

    mode = 'fail';
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForMenav(page);
    await waitForBodyLoaded(page);
    await page.fill('#search', '知乎');
    await page.waitForFunction(
      () => document.querySelectorAll('#search-results .site-card').length === 1,
      null,
      { timeout: 10000 }
    );
    const cached = await page.evaluate(() => ({
      name: document.querySelector('#search-results .site-card')?.getAttribute('data-name') || '',
      subtitle: document.querySelector('#search-results .subtitle')?.textContent || '',
      retryHidden: document.querySelector('.search-retry-btn')?.hidden ?? true,
    }));
    assert.equal(cached.name, '知乎');
    assert.match(cached.subtitle, /共找到 1 条匹配项（正在使用已缓存的搜索索引）/);
    assert.equal(cached.retryHidden, false, '使用缓存时仍应提供重试按钮');

    await page.fill('#search', '文档');
    await page.waitForFunction(
      () =>
        document.querySelector('#search-results .site-card')?.getAttribute('data-name') ===
        '文档工具',
      null,
      { timeout: 10000 }
    );

    await page.fill('#search', '知乎');
    await page.waitForFunction(
      () =>
        document.querySelector('#search-results .site-card')?.getAttribute('data-name') === '知乎',
      null,
      { timeout: 10000 }
    );

    await page.click('.search-retry-btn');
    await page.waitForFunction(
      () =>
        (document.querySelector('#search-results .subtitle')?.textContent || '').includes(
          '搜索索引加载中'
        ),
      null,
      { timeout: 10000 }
    );
    await page.waitForFunction(
      () =>
        (document.querySelector('#search-results .subtitle')?.textContent || '').includes(
          '正在使用已缓存的搜索索引'
        ) && document.querySelectorAll('#search-results .site-card').length === 1,
      null,
      { timeout: 10000 }
    );
    const retriedCached = await page.evaluate(() => ({
      name: document.querySelector('#search-results .site-card')?.getAttribute('data-name') || '',
      retryHidden: document.querySelector('.search-retry-btn')?.hidden ?? true,
    }));
    assert.equal(retriedCached.name, '知乎');
    assert.equal(retriedCached.retryHidden, false);

    mode = 'updated';
    await page.click('.search-retry-btn');
    await page.waitForFunction(
      () =>
        (document.querySelector('#search-results .subtitle')?.textContent || '').includes(
          '搜索索引加载中'
        ),
      null,
      { timeout: 10000 }
    );
    await page.waitForFunction(
      () =>
        (document.querySelector('#search-results .subtitle')?.textContent || '') ===
        '共找到 1 条匹配项',
      null,
      { timeout: 10000 }
    );
    const recovered = await page.evaluate(() => ({
      retryHidden: document.querySelector('.search-retry-btn')?.hidden ?? true,
    }));
    assert.equal(recovered.retryHidden, true, '网络恢复后应隐藏重试按钮');
  } finally {
    await context.close();
  }
}

async function runMobileAccessibilityContract(browser, baseUrl) {
  // 减少动效
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    try {
      await openPage(page, baseUrl, '/');
      await waitForBodyLoaded(page);
      const reduced = await page.evaluate(() => {
        const card = document.querySelector('.site-card');
        const bottomNavItem = document.querySelector('.bottom-nav-item');
        const searchBox = document.querySelector('.search-box');
        const parseSeconds = (value) =>
          String(value)
            .split(',')
            .map((part) => {
              const trimmed = part.trim();
              if (trimmed.endsWith('ms')) return parseFloat(trimmed) / 1000;
              if (trimmed.endsWith('s')) return parseFloat(trimmed);
              return 0;
            })
            .reduce((max, value) => Math.max(max, value), 0);
        return {
          cardTransition: card ? parseSeconds(getComputedStyle(card).transitionDuration) : -1,
          bottomNavTransition: bottomNavItem
            ? parseSeconds(getComputedStyle(bottomNavItem).transitionDuration)
            : -1,
          searchTransition: searchBox
            ? parseSeconds(getComputedStyle(searchBox).transitionDuration)
            : -1,
        };
      });
      assert.ok(
        reduced.cardTransition >= 0 && reduced.cardTransition <= 0.001,
        '减少动效时应关闭卡片过渡：' + JSON.stringify(reduced)
      );
      assert.ok(
        reduced.bottomNavTransition >= 0 && reduced.bottomNavTransition <= 0.001,
        '减少动效时应关闭底部 TAB 过渡：' + JSON.stringify(reduced)
      );
      assert.ok(
        reduced.searchTransition >= 0 && reduced.searchTransition <= 0.001,
        '减少动效时应关闭搜索框过渡：' + JSON.stringify(reduced)
      );
    } finally {
      await context.close();
    }
  }

  // 长标题与 200% 缩放（极窄视口）
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    try {
      await openPage(page, baseUrl, '/');
      await waitForBodyLoaded(page);
      await page.evaluate(() => {
        const longTitle = '很长的页面标题'.repeat(8);
        const longSubtitle = 'long subtitle words '.repeat(8);
        document.querySelector('.welcome-title').textContent = longTitle;
        document.querySelector('.welcome-subtitle').textContent = longSubtitle;
      });
      for (const width of [390, 320, 195]) {
        await page.setViewportSize({ width, height: 844 });
        await page.waitForTimeout(50);
        await assertNoHorizontalOverflow(page, `长标题 ${width}`);
      }
    } finally {
      await context.close();
    }
  }

  // 书签页长标题与桌面 200% 缩放
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await openPage(page, baseUrl, '/?page=bookmarks');
      await waitForRouteState(page, { pageId: 'bookmarks' });
      await page.evaluate(() => {
        const title = document.querySelector('.page.active .welcome-title-row h1');
        if (title) title.textContent = '很长的书签页标题'.repeat(8);
      });
      await assertNoHorizontalOverflow(page, '书签页长标题 1280');
      await page.setViewportSize({ width: 640, height: 400 });
      await page.waitForTimeout(50);
      await assertNoHorizontalOverflow(page, '书签页长标题 640（200% 缩放）');
    } finally {
      await context.close();
    }
  }
}

// 对应 README「先在本地试用」：默认示例输入 zhihu 命中知乎，书签页可直接打开
async function runReadmeDemoContract(browser, baseUrl) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await openPage(page, baseUrl, '/');
    await page.focus('#search');
    await page.fill('#search', 'zhihu');
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('#search-results .site-card')].some((node) =>
          (node.textContent || '').includes('知乎')
        ),
      null,
      { timeout: 10000 }
    );

    const hit = await page.evaluate(() => {
      const card = [...document.querySelectorAll('#search-results .site-card')].find((node) =>
        (node.textContent || '').includes('知乎')
      );
      return {
        href: card?.getAttribute('href') || '',
        title: card?.querySelector('h3')?.textContent?.trim() || '',
      };
    });
    assert.ok(
      hit.href.includes('zhihu.com'),
      `README 示例 zhihu 应命中知乎链接：${JSON.stringify(hit)}`
    );
    assert.equal(hit.title, '知乎');

    await openPage(page, baseUrl, '/?page=bookmarks');
    await waitForRouteState(page, { pageId: 'bookmarks' });
    assert.equal(
      await page.evaluate(() => document.querySelector('.page.active')?.id || ''),
      'bookmarks',
      'README 提到的书签页应可直接打开'
    );
  } finally {
    await context.close();
  }
}

async function main() {
  const elapsedMs = startTimer();
  const repoRoot = path.resolve(__dirname, '..', '..');
  const distDir = process.env.MENAV_BROWSER_DIST
    ? path.resolve(process.env.MENAV_BROWSER_DIST)
    : path.join(repoRoot, 'dist');
  const messages = [];
  const { server, port } = await startServer({
    rootDir: distDir,
    host: '127.0.0.1',
    port: 0,
    strictPort: true,
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let browser;

  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
        : {}),
    });
    const page = await browser.newPage();
    page.on('console', (message) => {
      messages.push({ type: message.type(), text: message.text() });
    });
    page.on('pageerror', (error) => {
      messages.push({ type: 'error', text: error.message });
    });

    await runRouteContract(page, baseUrl);
    await runRuntimeConfigContract(page, baseUrl);
    await runDomThemeSearchContract(page, baseUrl);
    await runSidebarBreakpointContract(page, baseUrl);
    await runStorageFailureContract(browser, baseUrl);
    await runPinyinLazyContract(browser, baseUrl);
    await runFontsContract(browser, baseUrl, distDir);
    await runSearchRankingContract(browser, baseUrl);
    await runSearchIndexRetryContract(browser, baseUrl);
    await runSearchStaleQueryContract(browser, baseUrl);
    await runSearchHighlightContract(browser, baseUrl);
    await runSearchKeyboardContract(browser, baseUrl);
    await runMobileHomeContract(browser, baseUrl);
    await runMobileResponsiveContract(browser, baseUrl);
    await runPageHeaderContract(browser, baseUrl);
    await runWeakNetworkCacheContract(browser, baseUrl);
    await runMobileAccessibilityContract(browser, baseUrl);
    await runReadmeDemoContract(browser, baseUrl);
    await assertNoConsoleErrors(messages);

    log.ok('完成', { ms: elapsedMs(), url: baseUrl });
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

if (require.main === module) {
  main().catch((error) => {
    log.error('失败', { message: error && error.message ? error.message : String(error) });
    if (error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  });
}
