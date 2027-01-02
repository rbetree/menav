import assert from 'node:assert/strict';
import { chromium } from 'playwright';

export const WIRED_BINDINGS = {
  CF_ACCOUNT_ID: 'test-account',
  CF_PAGES_PROJECT: 'menav-test',
  CF_API_TOKEN: 'test-api-token',
  BUILD_TOKEN: 'test-build-token',
};

/** 可控的 Pages API 模拟：只覆盖管理台发布流程需要的部署与产物标记。 */
export function createPagesMock() {
  const deployments = [];
  const snapshots = new Map();
  let canonical;
  return {
    deployments,
    snapshots,
    rejectNext: false,
    failNext: false,
    succeed(id) {
      const deployment = deployments.find((item) => item.id === id);
      deployment.latest_stage = { name: 'deploy', status: 'success' };
      canonical = deployment;
    },
    fail(id) {
      deployments.find((item) => item.id === id).latest_stage = {
        name: 'build',
        status: 'failure',
      };
    },
    async fetch(request) {
      const url = new URL(request.url);
      if (url.hostname === 'api.cloudflare.com') {
        assert.equal(request.headers.get('authorization'), 'Bearer test-api-token');
        let result;
        if (request.method === 'POST') {
          if (this.rejectNext) {
            this.rejectNext = false;
            return Response.json({ success: false }, { status: 403 });
          }
          await request.formData();
          const id = 'deployment-' + (deployments.length + 1);
          result = {
            id,
            url: `https://${id}.menav-test.pages.dev`,
            environment: 'production',
            deployment_trigger: {
              type: 'ad_hoc',
              metadata: {
                branch: 'main',
                commit_message: 'Merge pull request #114 from rbetree/docs/community-standards',
                commit_dirty: false,
              },
            },
            latest_stage: { name: 'build', status: 'active' },
          };
          deployments.push(result);
          if (this.failNext) {
            this.failNext = false;
            result.latest_stage = { name: 'build', status: 'failure' };
          }
        } else if (url.pathname.endsWith('/deployments')) {
          result = deployments.toReversed();
        } else if (/\/deployments\//.test(url.pathname)) {
          result = deployments.find((item) => url.pathname.endsWith('/' + item.id));
        } else {
          result = { canonical_deployment: canonical };
        }
        return Response.json({ success: true, result });
      }
      const id = url.hostname.split('.')[0];
      if (url.pathname === '/menav-build.json' && snapshots.has(id)) {
        const snapshot = snapshots.get(id);
        return Response.json({
          publicationId: snapshot.publicationId,
          revision: snapshot.revision,
        });
      }
      return new Response('not found', { status: 404 });
    },
  };
}

export async function launchBrowser() {
  return chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : {}),
  });
}

export async function openAdmin(browser, url) {
  const page = await browser.newPage();
  const errors = [];
  const cspErrors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (
      message.type() === 'error' &&
      /Content Security Policy|Refused to (?:load|execute|apply)/i.test(message.text())
    ) {
      cspErrors.push(message.text());
    }
  });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.route('https://example.com/**', (route) => route.fulfill({ status: 404, body: '' }));
  return { page, errors, cspErrors, url };
}

export async function seedSite(app, site, pages) {
  const result = await app.request('POST', '/api/seed?reset=1', {
    settings: {
      site: JSON.stringify(site),
      assets: JSON.stringify({ 'assets/logo.svg': Buffer.from('<svg/>').toString('base64') }),
    },
    pages: pages ?? [{ id: 'home', label: '首页' }],
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
}

export async function waitForToast(page, text) {
  await page.waitForFunction(
    (value) =>
      [...document.querySelectorAll('.toast')].some((el) => el.textContent.includes(value)),
    text
  );
}
