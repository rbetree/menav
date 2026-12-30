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
      lineClamp: style.webkitLineClamp || '',
      overflow: style.overflow || '',
      whiteSpace: style.whiteSpace || '',
      clientHeight: title.clientHeight,
      scrollHeight: title.scrollHeight,
    };
    title.textContent = original;
    return layout;
  });
  assert.ok(mobileTitleLayout, '浏览器契约需要一张可测量标题的站点卡片');
  assert.equal(mobileTitleLayout.lineClamp, '2', '移动端标题最多显示两行');
  assert.equal(mobileTitleLayout.overflow, 'hidden', '移动端标题超出两行应隐藏');
  assert.equal(mobileTitleLayout.whiteSpace, 'normal', '移动端标题应允许换行');
  assert.ok(
    mobileTitleLayout.scrollHeight > mobileTitleLayout.clientHeight + 1,
    '移动端标题超过两行应被截断：' + JSON.stringify(mobileTitleLayout)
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
