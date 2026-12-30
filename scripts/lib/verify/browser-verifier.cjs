'use strict';

function firstLine(message) {
  return (
    String(message || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || ''
  );
}

async function runBrowserCheck({ url, page, query, timeoutMs, homePageId }) {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    return { status: 'skipped', detail: '未安装 Playwright，跳过浏览器验收' };
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (error) {
    return {
      status: 'skipped',
      detail: `浏览器不可用：${firstLine(error && error.message)}`,
    };
  }

  try {
    const context = await browser.newContext();
    const pageObj = await context.newPage();
    pageObj.setDefaultTimeout(timeoutMs);

    await pageObj.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await pageObj.waitForFunction(() => Boolean(document.querySelector('.nav-item.active')), null, {
      timeout: timeoutMs,
    });
    const home = await pageObj.evaluate(() => ({
      page: document.querySelector('.page.active')?.id || '',
      nav: document.querySelector('.nav-item.active')?.getAttribute('data-page') || '',
    }));
    if (!home.page) {
      return { status: 'failed', detail: '首页没有活动页面' };
    }
    if (homePageId && home.page !== homePageId) {
      return { status: 'failed', detail: `首页活动页面为 ${home.page}，期望 ${homePageId}` };
    }

    const targetUrl = new URL(url);
    targetUrl.searchParams.set('page', page);
    await pageObj.goto(targetUrl.toString(), { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await pageObj.waitForFunction(
      (pageId) => document.querySelector('.page.active')?.id === pageId,
      page,
      { timeout: timeoutMs }
    );
    const active = await pageObj.evaluate(() => ({
      page: document.querySelector('.page.active')?.id || '',
      nav: document.querySelector('.nav-item.active')?.getAttribute('data-page') || '',
    }));
    if (active.page !== page) {
      return {
        status: 'failed',
        detail: `直达页面 ${page} 未激活（实际 ${active.page || '无'}）`,
      };
    }

    await pageObj.fill('#search', query);
    await pageObj.waitForFunction(
      () => document.querySelectorAll('#search-results .site-card').length > 0,
      null,
      { timeout: timeoutMs }
    );
    const hit = await pageObj.evaluate(() => {
      const card = document.querySelector('#search-results .site-card');
      return {
        title: card?.querySelector('h3')?.textContent?.trim() || '',
        href: card?.getAttribute('href') || '',
      };
    });
    return {
      status: 'ok',
      detail: `活动页面 ${page}，搜索 ${query} 命中 ${hit.title || hit.href || '结果'}`,
    };
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error);
    if ((error && error.name === 'TimeoutError') || /timeout/i.test(message)) {
      return { status: 'timeout', detail: `浏览器验收超时：${firstLine(message)}` };
    }
    return { status: 'failed', detail: `浏览器验收失败：${firstLine(message)}` };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

module.exports = { runBrowserCheck };
