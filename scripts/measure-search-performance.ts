import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

import yaml from 'js-yaml';
import { chromium, devices } from 'playwright';

const repoRoot = path.resolve(__dirname, '..');
const SAMPLE_SIZES = (process.env.BENCH_SIZES || '100,1000,5000')
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);
const SEED = 0x5eed1010;
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5;
const WARMUP_ROUNDS = 1;
const SEARCH_INDEX_FILE = 'search-index.json';
const FIRST_QUERY = '工具';
const SECOND_QUERY = 'docs';
const NETWORK_LATENCY_MS = 40;
const DOWNLOAD_THROUGHPUT_BYTES_PER_SECOND = 1_250_000;
const UPLOAD_THROUGHPUT_BYTES_PER_SECOND = 625_000;
const CPU_THROTTLE_RATE = 4;
const DEVICE_NAME = 'Pixel 5';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
};
const COMPRESSIBLE_EXTENSIONS = new Set(['.html', '.js', '.css', '.json', '.svg']);

type BenchAsset = { body: Buffer; extension: string };

function loadBenchAssets(rootDir: string): Map<string, BenchAsset> {
  const assets = new Map<string, BenchAsset>();
  const walk = (dir: string, urlPrefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const urlPath = `${urlPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(fullPath, urlPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const asset = {
        body: fs.readFileSync(fullPath),
        extension: path.extname(entry.name).toLowerCase(),
      };
      assets.set(urlPath, asset);
      if (entry.name === 'index.html') assets.set(`${urlPrefix}/`, asset);
    }
  };
  walk(path.resolve(rootDir), '');
  return assets;
}

function startBenchServer(rootDir: string): Promise<{ server: http.Server; baseUrl: string }> {
  const assets = loadBenchAssets(rootDir);
  const server = http.createServer((request, response) => {
    let rawPath: string;
    try {
      rawPath = decodeURIComponent((request.url || '/').split('?')[0] || '/');
    } catch {
      response.statusCode = 400;
      response.end('Bad Request');
      return;
    }
    const asset = assets.get(rawPath) ?? assets.get(`${rawPath.replace(/\/+$/, '')}/`);
    if (!asset) {
      response.statusCode = 404;
      response.end('Not Found');
      return;
    }
    const compress =
      COMPRESSIBLE_EXTENSIONS.has(asset.extension) &&
      String(request.headers['accept-encoding'] || '').includes('gzip');
    const payload = compress ? zlib.gzipSync(asset.body, { level: 6 }) : asset.body;
    response.setHeader('Content-Type', MIME_TYPES[asset.extension] || 'application/octet-stream');
    response.setHeader('Content-Length', String(payload.length));
    if (compress) response.setHeader('Content-Encoding', 'gzip');
    response.end(payload);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('无法获取测量服务器端口'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

type BenchMetrics = {
  round: number;
  pass: number;
  firstTotalMatches: number;
  firstRenderedCards: number;
  secondTotalMatches: number;
  secondRenderedCards: number;
  firstClickableMs: number;
  firstSearchMs: number;
  secondSearchMs: number;
  indexParseMs: number;
  firstRenderMs: number;
  secondRenderMs: number;
  indexFetchMs: number;
  longTaskCount: number;
  longTaskMaxMs: number;
  longTaskTotalMs: number;
  fontRequestCount: number;
  fontBytes: number;
  externalRequestCount: number;
};

type DatasetResult = {
  size: number;
  indexRawBytes: number;
  indexGzipBytes: number;
  scriptRawBytes: number;
  scriptGzipBytes: number;
  firstQuery: { query: string; totalMatches: number; renderedCards: number };
  secondQuery: { query: string; totalMatches: number; renderedCards: number };
  rounds: BenchMetrics[];
};

type PageBenchState = {
  longTasks: Array<{ start: number; duration: number }>;
  longTasksSupported: boolean;
  firstClickableAt: number | null;
  lastRafStart: number | null;
  lastResultRafStart: number | null;
  firstSearch: { startAt: number; renderAt: number; rafStartAt: number; cards: number } | null;
  secondSearch: { startAt: number; renderAt: number; rafStartAt: number; cards: number } | null;
};

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length) % values.length];
}

function createSampleCategories(count: number): Array<{
  name: string;
  icon: string;
  sites: Array<{ name: string; url: string; icon: string; description: string }>;
}> {
  const random = createRandom(SEED);
  const weights = [0.45, 0.25, 0.15, 0.08, 0.05, 0.02];
  const categoryNames = ['文档工具', '开发资源', '设计灵感', '学习资料', '效率协作', '其他收藏'];
  const counts = weights.map((weight) => Math.floor(count * weight));
  counts[counts.length - 1] += count - counts.reduce((sum, value) => sum + value, 0);

  const zhPrefixes = [
    '文档',
    '设计',
    '开发',
    '效率',
    '学习',
    '协作',
    '数据',
    '运维',
    '安全',
    '创作',
  ];
  const zhSuffixes = ['集合', '清单', '入口', '导航', '工作台', '资料库', '指南', '手册'];
  const enTopics = ['Hub', 'Tools', 'Guide', 'Portal', 'Library', 'Notes', 'Center', 'Workspace'];
  const domains = [
    'docs.example.cn',
    'tools.example.org',
    'app.example.net',
    'wiki.example.io',
    'design.example.dev',
    'learn.example.com',
  ];
  const zhDescriptions = [
    '中文站点描述，覆盖常见使用场景与入口说明',
    '用于整理日常收藏和快速访问的资料集合',
    '包含示例、说明和更新记录的中文导航条目',
    '面向个人工作流的链接汇总，描述长度各不相同',
  ];
  const enDescriptions = [
    'English sample description for a bookmark entry',
    'A longer English description covering common reference links and notes',
    'Short English description',
    'Mixed 中英文描述 with additional context for search matching',
  ];
  const icons = ['fas fa-link', 'fas fa-book', 'fas fa-code', 'fas fa-star', 'fas fa-globe'];

  let index = 0;
  return categoryNames.map((name, categoryIndex) => {
    const sites = Array.from({ length: counts[categoryIndex] }, () => {
      index += 1;
      const isChinese = random() < 0.55;
      const title = isChinese
        ? `${pick(random, zhPrefixes)}工具 ${pick(random, zhSuffixes)} ${index}`
        : `Docs ${pick(random, enTopics)} ${index}`;
      const description = isChinese
        ? `${pick(random, zhDescriptions)}（样本 ${index}）`
        : `${pick(random, enDescriptions)} #${index}`;
      const domain = pick(random, domains);
      const slug = `item-${index}-${Math.floor(random() * 1_000_000)}`;
      const url = `https://${domain}/${categoryIndex + 1}/${slug}?from=bench&seed=${SEED}`;
      return { name: title, url, icon: pick(random, icons), description };
    });
    return { name, icon: 'fas fa-folder', sites };
  });
}

function writeSampleConfig(configDir: string, count: number): void {
  fs.mkdirSync(path.join(configDir, 'pages'), { recursive: true });
  const defaultSite = yaml.loadAll(
    fs.readFileSync(path.join(repoRoot, 'config', '_default', 'site.yml'), 'utf8')
  )[0] as Record<string, unknown>;
  const site = {
    ...defaultSite,
    icons: { mode: 'manual', region: 'cn' },
    rss: { ...(defaultSite.rss as Record<string, unknown>), enabled: false },
    github: { ...(defaultSite.github as Record<string, unknown>), username: '' },
    navigation: [{ name: '常用', icon: 'fas fa-star', id: 'common' }],
  };
  fs.writeFileSync(path.join(configDir, 'site.yml'), yaml.dump(site));
  fs.writeFileSync(
    path.join(configDir, 'pages', 'common.yml'),
    yaml.dump({
      title: '常用',
      subtitle: '性能样本',
      template: 'page',
      categories: createSampleCategories(count),
    })
  );
}

function runBuild(configDir: string): void {
  const result = spawnSync(
    process.execPath,
    [
      '-r',
      path.join(repoRoot, 'scripts', 'register-ts.cjs'),
      path.join(repoRoot, 'scripts', 'build.ts'),
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        MENAV_CONFIG_DIR: configDir,
        MENAV_CONFIG_DIAGNOSTICS: 'silent',
      },
      encoding: 'utf8',
    }
  );
  if (result.status !== 0) {
    throw new Error(`样本构建失败：${result.stderr || result.stdout || result.status}`);
  }
}

function parseTotalMatches(subtitle: string): number {
  const match = subtitle.match(/^共找到 ([\d,]+) 条/);
  return match ? Number(match[1].replace(/,/g, '')) : 0;
}

function buildPageInitScript(): string {
  return `(() => {
  const bench = {
    longTasks: [],
    longTasksSupported: false,
    firstClickableAt: null,
    lastRafStart: null,
    lastResultRafStart: null,
    firstSearch: null,
    secondSearch: null,
  };
  window.__bench = bench;
  const originalRaf = window.requestAnimationFrame;
  window.requestAnimationFrame = function (callback) {
    return originalRaf.call(window, function (timestamp) {
      const results = document.getElementById('search-results');
      const beforeSubtitle = results?.querySelector('.subtitle')?.textContent || '';
      const beforeCount = results?.querySelectorAll('.site-card').length ?? 0;
      const start = performance.now();
      bench.lastRafStart = start;
      const result = callback(timestamp);
      const afterSubtitle = results?.querySelector('.subtitle')?.textContent || '';
      const afterCount = results?.querySelectorAll('.site-card').length ?? 0;
      if (afterSubtitle !== beforeSubtitle || afterCount !== beforeCount) {
        bench.lastResultRafStart = start;
      }
      return result;
    });
  };
  try {
    new PerformanceObserver((list) => {
      list.getEntries().forEach((entry) => {
        bench.longTasks.push({ start: entry.startTime, duration: entry.duration });
      });
    }).observe({ type: 'longtask', buffered: true });
    bench.longTasksSupported = true;
  } catch {
    bench.longTasksSupported = false;
  }
  function checkClickable() {
    if (bench.firstClickableAt !== null) return;
    if (document.body && !document.body.classList.contains('loading')) {
      const card = document.querySelector('.page.active .site-card');
      if (card) {
        const rect = card.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && rect.top < innerHeight && rect.bottom > 0) {
          const x = Math.min(innerWidth - 1, Math.max(0, rect.left + rect.width / 2));
          const y = Math.min(innerHeight - 1, Math.max(0, rect.top + rect.height / 2));
          const hit = document.elementFromPoint(x, y);
          if (hit && (hit === card || card.contains(hit))) {
            bench.firstClickableAt = performance.now();
            return;
          }
        }
      }
    }
    requestAnimationFrame(checkClickable);
  }
  requestAnimationFrame(checkClickable);
})();`;
}

async function dispatchSearch(
  page: import('playwright').Page,
  query: string,
  key: 'firstSearch' | 'secondSearch'
): Promise<void> {
  await page.evaluate(
    ({ query, key }) => {
      const bench = (window as unknown as { __bench: PageBenchState }).__bench;
      const results = document.getElementById('search-results') as HTMLElement;
      const subtitle = results.querySelector('.subtitle') as HTMLElement | null;
      const previousSubtitle = subtitle ? subtitle.textContent || '' : '';
      const previousFirstCard =
        results.querySelector('.site-card')?.getAttribute('data-name') || '';
      bench.lastResultRafStart = null;
      const startAt = performance.now();
      const observer = new MutationObserver(() => {
        const cards = results.querySelectorAll('.site-card').length;
        const subtitleText = subtitle ? subtitle.textContent || '' : '';
        const firstCard = results.querySelector('.site-card')?.getAttribute('data-name') || '';
        const finalSubtitle = /^共找到 [\d,]+ 条/.test(subtitleText);
        const changed = subtitleText !== previousSubtitle || firstCard !== previousFirstCard;
        if (results.classList.contains('active') && finalSubtitle && changed && cards > 0) {
          bench[key] = {
            startAt,
            renderAt: performance.now(),
            rafStartAt: bench.lastResultRafStart ?? bench.lastRafStart ?? startAt,
            cards,
          };
          observer.disconnect();
        }
      });
      observer.observe(results, { childList: true, subtree: true, characterData: true });
      const input = document.getElementById('search') as HTMLInputElement;
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    },
    { query, key }
  );
}

async function runRoundWithRetry(
  browser: import('playwright').Browser,
  baseUrl: string,
  indexText: string,
  round: number,
  pass: number
): Promise<BenchMetrics> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await runRound(browser, baseUrl, indexText, round, pass);
    } catch (error) {
      lastError = error;
      console.warn(
        `round ${pass}-${round} attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  throw lastError;
}

async function runRound(
  browser: import('playwright').Browser,
  baseUrl: string,
  indexText: string,
  round: number,
  pass: number
): Promise<BenchMetrics> {
  const context = await browser.newContext({
    ...devices[DEVICE_NAME],
    locale: 'zh-CN',
    timezoneId: 'UTC',
    colorScheme: 'dark',
  });
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  await client.send('Network.enable');
  await client.send('Network.setCacheDisabled', { cacheDisabled: true });
  await client.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: NETWORK_LATENCY_MS,
    downloadThroughput: DOWNLOAD_THROUGHPUT_BYTES_PER_SECOND,
    uploadThroughput: UPLOAD_THROUGHPUT_BYTES_PER_SECOND,
    connectionType: 'cellular4g',
  });
  await client.send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE_RATE });

  const fontRequests = new Map<string, string>();
  const externalRequests: string[] = [];
  let fontBytes = 0;
  client.on('Network.requestWillBeSent', (event) => {
    if (!event.request.url.startsWith(baseUrl)) externalRequests.push(event.request.url);
  });
  client.on('Network.responseReceived', (event) => {
    if (event.type === 'Font') fontRequests.set(event.requestId, event.response.url);
  });
  client.on('Network.loadingFinished', (event) => {
    if (fontRequests.has(event.requestId)) fontBytes += event.encodedDataLength;
  });

  await page.addInitScript(buildPageInitScript());

  try {
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(
      () => (window as unknown as { __bench?: PageBenchState }).__bench?.firstClickableAt != null,
      null,
      { timeout: 60000 }
    );
    await page.waitForLoadState('load', { timeout: 60000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);

    // 聚焦会懒加载拼音脚本；先等它完成，首搜只测索引请求与结果渲染
    await page.focus('#search', { timeout: 60000 });
    await page.waitForFunction(
      () => typeof (window as { PinyinMatch?: unknown }).PinyinMatch !== 'undefined',
      null,
      {
        timeout: 60000,
      }
    );
    await page.waitForTimeout(200);

    await dispatchSearch(page, FIRST_QUERY, 'firstSearch');
    await page.waitForFunction(
      () => (window as unknown as { __bench?: PageBenchState }).__bench?.firstSearch != null,
      null,
      { timeout: 60000 }
    );
    const firstSubtitle = await page.evaluate(
      () => document.querySelector('#search-results .subtitle')?.textContent || ''
    );

    await dispatchSearch(page, SECOND_QUERY, 'secondSearch');
    await page.waitForFunction(
      () => (window as unknown as { __bench?: PageBenchState }).__bench?.secondSearch != null,
      null,
      { timeout: 60000 }
    );

    const state = await page.evaluate(() => {
      const bench = (window as unknown as { __bench: PageBenchState }).__bench;
      const resource = performance
        .getEntriesByType('resource')
        .find((entry) => entry.name.includes('search-index.json')) as
        | PerformanceResourceTiming
        | undefined;
      return {
        firstClickableAt: bench.firstClickableAt ?? 0,
        firstSearch: bench.firstSearch,
        secondSearch: bench.secondSearch,
        secondSubtitle: document.querySelector('#search-results .subtitle')?.textContent || '',
        longTasks: bench.longTasks,
        indexFetchMs: resource ? resource.duration : 0,
      };
    });

    if (!state.firstSearch || !state.secondSearch) throw new Error('搜索未完成渲染');
    const indexParseMs = await page.evaluate((text) => {
      const durations: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const start = performance.now();
        JSON.parse(text);
        durations.push(performance.now() - start);
      }
      durations.sort((left, right) => left - right);
      return durations[1];
    }, indexText);
    const longTasks = state.longTasks;

    return {
      round,
      pass,
      firstTotalMatches: parseTotalMatches(firstSubtitle),
      firstRenderedCards: state.firstSearch.cards,
      secondTotalMatches: parseTotalMatches(state.secondSubtitle),
      secondRenderedCards: state.secondSearch.cards,
      firstClickableMs: state.firstClickableAt,
      firstSearchMs: state.firstSearch.renderAt - state.firstSearch.startAt,
      secondSearchMs: state.secondSearch.renderAt - state.secondSearch.startAt,
      indexParseMs,
      firstRenderMs: state.firstSearch.renderAt - state.firstSearch.rafStartAt,
      secondRenderMs: state.secondSearch.renderAt - state.secondSearch.rafStartAt,
      indexFetchMs: state.indexFetchMs,
      longTaskCount: longTasks.length,
      longTaskMaxMs: longTasks.reduce((max, task) => Math.max(max, task.duration), 0),
      longTaskTotalMs: longTasks.reduce((sum, task) => sum + task.duration, 0),
      fontRequestCount: fontRequests.size,
      fontBytes,
      externalRequestCount: externalRequests.length,
    };
  } finally {
    await context.close();
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function summarize(
  rounds: BenchMetrics[]
): Record<string, { median: number; min: number; max: number }> {
  const keys: Array<keyof BenchMetrics> = [
    'firstClickableMs',
    'firstSearchMs',
    'secondSearchMs',
    'indexParseMs',
    'firstRenderMs',
    'secondRenderMs',
    'indexFetchMs',
    'longTaskCount',
    'longTaskMaxMs',
    'longTaskTotalMs',
    'fontRequestCount',
    'fontBytes',
  ];
  const summary: Record<string, { median: number; min: number; max: number }> = {};
  keys.forEach((key) => {
    const values = rounds.map((round) => Number(round[key]));
    summary[key] = {
      median: median(values),
      min: Math.min(...values),
      max: Math.max(...values),
    };
  });
  return summary;
}

async function main(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'menav-search-bench-'));
  const browser = await chromium.launch({ headless: true });
  const results: DatasetResult[] = [];
  try {
    for (const size of SAMPLE_SIZES) {
      const configDir = path.join(tempRoot, `config-${size}`);
      writeSampleConfig(configDir, size);
      runBuild(configDir);

      const indexPath = path.join(repoRoot, 'dist', SEARCH_INDEX_FILE);
      const scriptPath = path.join(repoRoot, 'dist', 'script.js');
      const indexBuffer = fs.readFileSync(indexPath);
      const scriptBuffer = fs.readFileSync(scriptPath);

      const { server, baseUrl } = await startBenchServer(path.join(repoRoot, 'dist'));
      const indexText = indexBuffer.toString('utf8');
      const rounds: BenchMetrics[] = [];
      try {
        for (let warmup = 0; warmup < WARMUP_ROUNDS; warmup += 1) {
          await runRoundWithRetry(browser, baseUrl, indexText, -1 - warmup, 0);
        }
        for (let pass = 1; pass <= 2; pass += 1) {
          for (let round = 1; round <= ROUNDS; round += 1) {
            rounds.push(await runRoundWithRetry(browser, baseUrl, indexText, round, pass));
          }
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      const firstPass = rounds.filter((round) => round.pass === 1);
      const secondPass = rounds.filter((round) => round.pass === 2);
      results.push({
        size,
        indexRawBytes: indexBuffer.length,
        indexGzipBytes: zlib.gzipSync(indexBuffer, { level: 6 }).length,
        scriptRawBytes: scriptBuffer.length,
        scriptGzipBytes: zlib.gzipSync(scriptBuffer, { level: 6 }).length,
        firstQuery: {
          query: FIRST_QUERY,
          totalMatches: firstPass[0]?.firstTotalMatches ?? 0,
          renderedCards: firstPass[0]?.firstRenderedCards ?? 0,
        },
        secondQuery: {
          query: SECOND_QUERY,
          totalMatches: firstPass[0]?.secondTotalMatches ?? 0,
          renderedCards: firstPass[0]?.secondRenderedCards ?? 0,
        },
        rounds,
      });
      console.log(
        JSON.stringify({
          size,
          indexRawBytes: indexBuffer.length,
          indexGzipBytes: zlib.gzipSync(indexBuffer, { level: 6 }).length,
          pass1: summarize(firstPass),
          pass2: summarize(secondPass),
          externalRequests: rounds.reduce((sum, round) => sum + round.externalRequestCount, 0),
        })
      );
    }
  } finally {
    await browser.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  const outputPath = process.env.BENCH_OUTPUT;
  if (outputPath) fs.writeFileSync(outputPath, JSON.stringify(results, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
