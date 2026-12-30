const fs = require('node:fs');
const dns = require('node:dns').promises;
const originalLookup = dns.lookup.bind(dns);
const originalFetch = globalThis.fetch;
const TEST_DNS_ADDRESS = { address: '93.184.216.34', family: 4 };
const MOCKED_DNS_HOSTS = new Set(['api.github.com', 'raw.githubusercontent.com', 'github.com']);

const failTargets = new Set(
  String(process.env.MENAV_TEST_FAIL_TARGETS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
);
const emptyFeeds = new Set(
  String(process.env.MENAV_TEST_EMPTY_FEEDS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
);

// 仅用于同步脚本集成测试：模拟外站响应，不访问真实网络。
dns.lookup = (hostname, options) => {
  const normalized = String(hostname).toLowerCase();
  if (normalized.endsWith('.example') || MOCKED_DNS_HOSTS.has(normalized)) {
    return Promise.resolve(options && options.all ? [TEST_DNS_ADDRESS] : TEST_DNS_ADDRESS);
  }
  return originalLookup(hostname, options);
};

function rss(items) {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>测试源</title><link>https://a.example</link><description>测试</description>${items}</channel></rss>`;
}

function item(title, link, pubDate) {
  return `<item><title>${title}</title><link>${link}</link><pubDate>${pubDate}</pubDate></item>`;
}

globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  const host = url.hostname.toLowerCase();
  const target = host + url.pathname;
  if (process.env.MENAV_SYNC_TEST_LOG) {
    fs.appendFileSync(
      process.env.MENAV_SYNC_TEST_LOG,
      JSON.stringify({ url: url.href, cache: process.env.MENAV_SNAPSHOT_CACHE_DIR || '' }) + '\n'
    );
  }
  if (failTargets.has(host) || failTargets.has(target)) {
    return new Response('unavailable', { status: 503 });
  }
  if (host === 'a.example') {
    if (url.pathname === '/') {
      return new Response(
        '<html><head><link rel="alternate" type="application/rss+xml" href="/feed?token=secret-token"></head></html>',
        { headers: { 'content-type': 'text/html' } }
      );
    }
    if (url.pathname === '/feed') {
      const body = emptyFeeds.has('a.example')
        ? ''
        : item('新甲文章', 'https://a.example/new', 'Tue, 08 Sep 2026 12:00:00 GMT');
      return new Response(rss(body), {
        headers: { 'content-type': 'application/rss+xml' },
      });
    }
    return new Response('missing', { status: 404 });
  }
  if (host === 'b.example') {
    if (url.pathname === '/') {
      return new Response(
        '<html><head><link rel="alternate" type="application/rss+xml" href="/feed"></head></html>',
        { headers: { 'content-type': 'text/html' } }
      );
    }
    if (url.pathname === '/feed') {
      const body = emptyFeeds.has('b.example')
        ? ''
        : item('乙站文章', 'https://b.example/new', 'Wed, 09 Sep 2026 12:00:00 GMT');
      return new Response(rss(body), {
        headers: { 'content-type': 'application/rss+xml' },
      });
    }
    return new Response('missing', { status: 404 });
  }
  if (host === 'raw.githubusercontent.com') {
    return Response.json({ TypeScript: { color: '#3178c6' }, Rust: { color: '#dea584' } });
  }
  if (host === 'api.github.com') {
    if (url.pathname === '/repos/a/one') {
      return Response.json({
        full_name: 'a/one',
        language: 'TypeScript',
        stargazers_count: 42,
        forks_count: 3,
      });
    }
    if (url.pathname === '/repos/b/two') {
      return Response.json({
        full_name: 'b/two',
        language: 'Rust',
        stargazers_count: 7,
        forks_count: 1,
      });
    }
    return new Response('missing', { status: 404 });
  }
  if (host === 'github.com') {
    if (url.pathname === '/users/tester/contributions') {
      return new Response(
        '<div class="js-yearly-contributions"><div class="heatmap">42 contributions</div></div>',
        { headers: { 'content-type': 'text/html' } }
      );
    }
    return new Response('missing', { status: 404 });
  }
  throw new Error('测试中不应请求未声明的外站：' + url.href);
};
