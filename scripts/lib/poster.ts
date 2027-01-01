import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

import { collectSitesRecursively } from '../../src/lib/site-data/sites.ts';

type PosterSite = {
  name?: string;
  url?: string;
  icon?: string;
  description?: string;
  [key: string]: unknown;
};

type PosterCategory = {
  name?: string;
  sites?: PosterSite[];
  [key: string]: unknown;
};

type PosterPageConfig = {
  categories?: PosterCategory[];
  [key: string]: unknown;
};

type PosterLogoSprite =
  | { kind: 'line' }
  | { kind: 'icon'; id: string; width: number; height: number };

type PosterSheetOptions = {
  night: boolean;
  desktopPng: string;
  mobilePng: string;
  iconDir: string;
};

type PosterImageSize = {
  width: number;
  height: number;
};

const POSTER_LOCALE = 'zh-CN';
const POSTER_TIMEZONE = 'Asia/Shanghai';
const POSTER_FIXED_TIME = '2026-10-24T09:41:00+08:00';
const POSTER_JPEG_QUALITY = 94;

const POSTER_VIEWPORTS = {
  desktop: { width: 1460, height: 722, deviceScaleFactor: 2 },
  mobile: { width: 393, height: 779, deviceScaleFactor: 2 },
  sheet: { width: 1920, height: 1080, deviceScaleFactor: 1.5 },
} as const;

// 置顶分类固定 10 项；示例配置增删站点后需要同步调整复拍脚本
const POSTER_PINNED_SITE_COUNT = 10;
const POSTER_DEMO_NOTION: PosterSite = {
  name: 'Notion',
  url: 'https://www.notion.so/',
  icon: 'fas fa-book',
  description: '笔记与知识管理',
};

const POSTER_LOGOS_DIR = path.join('assets', 'poster', 'logos');

// 底部图标分组与尺寸沿用旧稿：左侧部署生态，右侧实现技术
const POSTER_LOGO_SPRITE: readonly PosterLogoSprite[] = [
  { kind: 'icon', id: 'cloudflare-icon', width: 85, height: 51 },
  { kind: 'icon', id: 'github-icon', width: 46, height: 46 },
  { kind: 'icon', id: 'vercel-icon', width: 51, height: 44 },
  { kind: 'icon', id: 'netlify-icon', width: 56, height: 49 },
  { kind: 'icon', id: 'docker-icon', width: 68, height: 52 },
  { kind: 'line' },
  { kind: 'icon', id: 'astro-icon', width: 44, height: 55 },
  { kind: 'icon', id: 'nodejs-icon-alt', width: 45, height: 52 },
  { kind: 'icon', id: 'hono', width: 42, height: 54 },
  { kind: 'icon', id: 'git-icon', width: 47, height: 47 },
];

// 示例站 favicon 请求由本地图标响应，按站点域名映射到 assets/poster/logos 下的图标
// GitHub 与 OpenAI 使用真实运行时 favicon 服务返回的 32×32 PNG 原字节
const SITE_ICON_BY_HOST: Record<string, string> = {
  'linux.do': 'linux-tux',
  'google.com': 'google-icon',
  'github.com': 'github-favicon',
  'stackoverflow.com': 'stackoverflow-icon',
  'chat.openai.com': 'openai-favicon',
  'youtube.com': 'youtube-icon',
  'twitter.com': 'twitter',
  'reddit.com': 'reddit-icon',
  'notion.so': 'notion-icon',
  'figma.com': 'figma',
  'dribbble.com': 'dribbble-icon',
  'adobe.com': 'adobe-xd',
  'sketch.com': 'sketch',
  'ant.design': 'ant-design',
};

const POSTER_SITE_ICON_EXTENSIONS = ['.png', '.svg'] as const;

function resolvePosterIconDir(repoRoot: string): string {
  return path.join(repoRoot, POSTER_LOGOS_DIR);
}

function resolveSiteIconId(siteUrl: string): string | null {
  let host = '';
  try {
    host = new URL(siteUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const normalized = host.startsWith('www.') ? host.slice(4) : host;
  return SITE_ICON_BY_HOST[normalized] || null;
}

function resolvePosterSiteIconFile(iconId: string, iconDir: string): string {
  for (const extension of POSTER_SITE_ICON_EXTENSIONS) {
    const fileName = `${iconId}${extension}`;
    if (fs.existsSync(path.join(iconDir, fileName))) return fileName;
  }
  throw new Error(`缺少海报站点图标：${iconId}`);
}

function renderPosterLogoSvg(iconId: string, night: boolean, iconDir: string): string {
  const raw = fs.readFileSync(path.join(iconDir, `${iconId}.svg`), 'utf8');
  // 单色标志随海报底色反相；彩色标志保持原色
  if (iconId === 'github-icon') {
    return night ? raw.replace(/fill="#161614"/g, 'fill="#ffffff"') : raw;
  }
  if (iconId === 'vercel-icon') {
    return night ? raw.replace('<svg ', '<svg fill="#ffffff" ') : raw;
  }
  if (iconId === 'astro-icon') {
    return night ? raw : raw.replace(/fill="#fff"/g, 'fill="#17191e"');
  }
  return raw;
}

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

function buildPosterSheetHtml(options: PosterSheetOptions): string {
  const { night, desktopPng, mobilePng, iconDir } = options;
  const logo = (id: string, width: number, height: number): string =>
    `<img alt="" style="width:${width}px;height:${height}px" src="${svgDataUrl(renderPosterLogoSvg(id, night, iconDir))}">`;
  const navHtml = POSTER_LOGO_SPRITE.map((entry) =>
    entry.kind === 'line' ? '<i></i>' : logo(entry.id, entry.width, entry.height)
  ).join('');

  return `<!DOCTYPE html><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}body{background:#14191e}main{position:relative;isolation:isolate;overflow:hidden;width:1920px;height:1080px}
.night{background:radial-gradient(ellipse 69% 64% at 38% 45%,#7792b2 0%,#42546d 46%,#1b293e 77%,#0c121b)}
.day{background:radial-gradient(ellipse 87% 76% at 48% 37%,#fcf8f3 9%,#d4dfe7 49%,#9fb0bf 82%,#c1cbd4)}
.back{position:absolute;inset:0;isolation:isolate;overflow:hidden}
.night .back{background:linear-gradient(130deg,#0b1727 5%,transparent 45%),radial-gradient(ellipse 67% 83% at 102% -10%,#566f95 0%, #2c4263 40%,transparent 70%),radial-gradient(ellipse 40% 85% at 92% 79%,#8daece 0%,#4f7094 40%,transparent 90%)}
.day .back{background:linear-gradient(117deg,#94a9be 1%,transparent 44%),radial-gradient(ellipse 56% 51% at 26% 4%,#eff4fc 0%,transparent 75%),radial-gradient(ellipse 43% 79% at 92% 83%,#f9ecdc 0%,#e1e4e6 40%,transparent 90%)}
.beam{position:absolute;left:-180px;top:-1150px;width:2890px;height:1560px;border-radius:50%;transform:rotate(-23deg);box-shadow:inset 6px -18px 68px #d4ecff45, 4px 12px 84px #c6e4ff55,0px 1px 3px #d8ecffbc,inset 12px -200px 390px #a3cfff33;filter:blur(2px)}
.beam:nth-child(2){top:-1120px;left:-580px;transform:rotate(-38deg);filter:blur(15px);opacity:.7}
.beam:nth-child(3){left:920px;top:128px;transform:rotate(-27deg);filter:blur(.6px);box-shadow:inset 10px 5px 55px #e9f6ff5c,0 -32px 96px #bdd7ff55,0 0 4px #d5eaffbd,inset 0 150px 210px #283f6126}
.beam:nth-child(4){left:1015px;top:108px;transform:rotate(-35deg);opacity:.85;filter:blur(10px);box-shadow:inset 0 19px 99px #f4dac766,0 -64px 120px #eef7ff77}
.beam:nth-child(5){left:-990px;top:-1400px;transform:rotate(-27deg);opacity:.75;filter:blur(28px)}
.day .beam{opacity:1}.day .beam:nth-child(3){box-shadow: inset 20px 15px 110px #56739470,0 -40px 80px #eff8ffe8,0 -2px 1px #ffffffe8}.day .beam:first-child{box-shadow:inset 5px -15px 52px #f8fcffb5,0 1px 3px #edf6fffc,0 30px 80px #4e6e9980}
.surface{position:absolute;inset:660px 0 0;background:linear-gradient(to bottom,#a0bed500,#93acc680 24%,#495d77 41%,#1a2638 76%,#101a29 100%);mask-image:linear-gradient(transparent,#000 35%)}
.day .surface{background:linear-gradient(#c3d4dc00,#f2f5fa 36%,#ccd2dc 70%, #eef1f6)}
.glow{position:absolute;left:20px;top:650px;width:1900px;height:320px;background:radial-gradient(closest-side,#d4ecff 3%,#a8d1fda6 64%, transparent);opacity:.74;filter:blur(20px)}
.day .ground{opacity:.69}.day .shade{opacity:.46}.day .glow{background:radial-gradient(closest-side,#fffefa 9%,#fff8f3 42%,transparent)}
.grain{position:absolute;inset:0;mix-blend-mode:soft-light;opacity:.135;pointer-events:none;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 240 240' xmlns='http://www.w3.org/2000/svg' width='240' height='240'%3E%3Cfilter id='x'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.83' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Cpath fill='%23000' filter='url(%23x)' opacity='1' d='M0 0h240v240H0z'/%3E%3C/svg%3E")}
.pc{position:absolute;left:137px;top:82px;width:1396px;height:715px;--edge:#45494f}
.lid{position:absolute;inset:0;border-radius:37px 37px 9px 9px;padding:4px;background:linear-gradient(120deg,#9aa4b1 1%,#dce3ef 2%,#666b73 5%,#afb1b8 7%,#484c52 58%,#dcdfe3 83%,#606975 93%,#fafaff 100%);box-shadow:-10px 10px 40px #06132533,0 .6px 2px 1px #0009,0 0 1px 1px #e4f3ff9e}
.bezel{position:relative;display:flex;justify-content:center;align-items:flex-start;padding:14px 13px 0;background:linear-gradient(122deg,#222426,#080809 10%,#080809 80%,#151618);height:100%;border-radius:34px 34px 7px 7px;box-shadow:0 0 1px 1px #030303, inset 1px 1.5px 1.5px #ffffff15}
.bezel>img{display:block;width:100%;border-radius:18px 18px 3px 3px}
.eye{position:absolute;top:5px;left:50%;width:6px;height:6px;border-radius:50%;background:radial-gradient(ellipse at 70% 40%,#304777 2%,#0d1c31 33%,#101213 58%);box-shadow:0 0 0 1.4px #050608,0 0 0 2.6px #15171a}
.foot{position:absolute;left:-95px;right:-95px;height:34px;bottom:-28px;background:linear-gradient(90deg,#151922,#c4c7cf .16%,#fafbfc .45%,#5c606a 1%,#d7dce3 2%,#acb3bd 5%,#d8dde4 13%,#abb2bd 27%,#d0d3d9 55%,#b9c0cf 77%,#8b949f 91%,#ccd3db 98%,#535763 99%,white 99.6%,#3f424b);border-radius:2px 2px 43px 43px/2px 2px 23px 23px;box-shadow:inset 0 2px 1px #ffffffc0,inset 0 -2px 4px #0a0d11a0,inset 0 -10px 9px #272d3ad9,0px 4px 3px #0003}
.foot:before{content:"";position:absolute;left:42%;right:42%;height:13px;top:0;border-radius:0 0 14px 14px;background:linear-gradient(90deg,#50545d,#c1c3c9 4%,#a1a5ae 7%,#bcc0c9 92%,#d8dce2 96%,#434852 99%);box-shadow:inset 0 -1.5px 1px #f5f6f8a4, inset 0 4px 5px #30354071}
.foot:after{content:"";position:absolute;left:4%;right:4%;top:100%;height:5px;border-radius:0 0 8px 8px;background:linear-gradient(90deg,#121318,#272a30 9%,transparent 9.4% 90.6%,#121318 91%,#1d2228)}
.shade{position:absolute;top:800px;left:0;width:1720px;height:108px;background:radial-gradient(closest-side,#000e 11%,#040d1ced 52%,transparent);filter:blur(21px);opacity:.78}
.shade:after{content:"";position:absolute;top:6px;left:9%;right:8%;height:44px;background:#111f30;filter:blur(6px)}
.s-contact{position:absolute;top:823px;left:1.6%;width:1610px;height:20px;background:radial-gradient(closest-side,#000 20%,#000c 79%,transparent);filter:blur(4px)}
.phone{position:absolute;width:343px;height:715px;top:158px;right:72px;background:linear-gradient(112deg,#4a5057 0%,#f1f1f1 6%,#999ea7 11%,#585a62 21%,#c8ccd0 30%,#5c606e 57%,#f8feff 87%,#8c919a 91%,#ebeff4 96%,#333740);border-radius:57px;padding:5px;box-shadow:-6px 2px 7px #11233b33,-15px 14px 24px #0c1c3660,0 0 1.5px 1px #090b0d,inset 0 0 2px 1px #fff}
.phone:before,.phone:after{content:"";position:absolute;height:55px;width:3px;background:linear-gradient(#989ca2,#e4e6ec 7%,#747984 32%,#dee3ed 86%,#636671);left:-3px;top:202px;border-radius:3px 0 0 3px;box-shadow:0 68px 0 #8e94a2}
.phone:after{height:90px;left:auto;right:-3px;top:220px;box-shadow:none;border-radius:0 3px 3px 0}
.ph-inner{background:#050506;padding:9px;position:relative;height:100%;border-radius:53px;box-shadow:0 0 0 1.3px #141516,0 0 0 2px #fff9}
.ph-screen{position:relative;border-radius:44px;overflow:hidden;height:100%;background:#e0e0d8;padding-top:35px}
.day .ph-screen{background:#0d0c0b}
.ph-screen img{width:100%;display:block}
.isle{position:absolute;width:84px;height:22px;left:50%;top:10px;transform:translateX(-50%);border-radius:22px;background:#010101;box-shadow:0 0 1px #9993}
.isle .eye{top:8px;left:68px}
.ind{position:absolute;bottom:7px;width:36%;height:4px;background:#101111;left:32%;border-radius:5px}.day .ind{background:#e5e5e5}
.ground{position:absolute;right:-18px;top:843px;width:585px;height:77px;background:radial-gradient(closest-side,#030812ed 1%,#0913279c 30%,transparent 80%);filter:blur(9px)}
.ground:before{content:"";position:absolute;top:24px;left:24%;width:51%;height:12px;background:#060b13}
.logos{position:absolute;bottom:58px;left:50%;transform:translateX(-50%);display:flex;gap:52px;align-items:center;height:66px}
.logos i{height:34px;width:1px;background:#fcfdff46;margin:0 12px}
.day .logos i{background:#31445f52}.night .logos{filter:drop-shadow(0 3px 4px #02071833)}
</style><main class="${night ? 'night' : 'day'}">
<div class="back"><div class="beam"></div><div class="beam"></div><div class="beam"></div><div class="beam"></div><div class="beam"></div><div class="surface"></div><div class="glow"></div><div class="grain"></div></div>
<div class="shade"></div><div class="s-contact"></div>
<div class="pc"><div class="lid"><div class="bezel"><img src="${desktopPng}"><b class="eye"></b></div></div><div class="foot"></div></div>
<div class="ground"></div><div class="phone"><div class="ph-inner"><div class="ph-screen"><img src="${mobilePng}"><b class="isle"><b class="eye"></b></b><span class="ind"></span></div></div></div>
<div class="logos">${navHtml}</div></main>`;
}

function applyPosterDemoConfig(commonYaml: string): string {
  const docs = yaml.loadAll(commonYaml);
  const doc = (docs[0] || null) as PosterPageConfig | null;
  if (!doc || !Array.isArray(doc.categories)) {
    throw new Error('示例配置缺少 categories，无法应用海报演示差异');
  }
  const pinned = doc.categories.find((category) => category.name === '置顶');
  if (!pinned || !Array.isArray(pinned.sites)) {
    throw new Error('示例配置缺少「置顶」分类，无法应用海报演示差异');
  }
  const menav = pinned.sites.find((site) => site.name === 'Menav');
  if (menav) menav.name = 'MeNav';
  if (!pinned.sites.some((site) => site.name === 'Notion')) {
    pinned.sites.push({ ...POSTER_DEMO_NOTION });
  }
  if (pinned.sites.length !== POSTER_PINNED_SITE_COUNT) {
    throw new Error(
      `示例配置「置顶」分类应为 ${POSTER_PINNED_SITE_COUNT} 项，实际 ${pinned.sites.length} 项；请同步更新复拍脚本`
    );
  }
  return yaml.dump(doc, { lineWidth: -1, noRefs: true });
}

function applyPosterSiteIconMapping(pageYaml: string, iconDir: string): string {
  const docs = yaml.loadAll(pageYaml);
  docs.forEach((rawDoc) => {
    if (!rawDoc || typeof rawDoc !== 'object') return;
    const doc = rawDoc as { sites?: unknown[]; categories?: unknown[] };
    const sites: PosterSite[] = [];
    if (Array.isArray(doc.sites)) {
      doc.sites.forEach((site) => {
        if (site && typeof site === 'object') sites.push(site as PosterSite);
      });
    }
    if (Array.isArray(doc.categories)) {
      doc.categories.forEach((category) => collectSitesRecursively(category, sites));
    }
    sites.forEach((site) => {
      if (site.faviconUrl || site.forceIconMode === 'manual') return;
      const url = String(site.url || '').trim();
      if (!/^https?:\/\//i.test(url)) return;
      const iconId = resolveSiteIconId(url);
      if (iconId) {
        site.faviconUrl = `assets/poster/logos/${resolvePosterSiteIconFile(iconId, iconDir)}`;
      } else {
        site.forceIconMode = 'manual';
      }
    });
  });
  return docs.map((doc) => yaml.dump(doc, { lineWidth: -1, noRefs: true })).join('');
}

function readImageSize(filePath: string): PosterImageSize {
  const buffer = fs.readFileSync(filePath);
  if (
    buffer.length >= 24 &&
    buffer.readUInt32BE(0) === 0x89504e47 &&
    buffer.readUInt32BE(4) === 0x0d0a1a0a
  ) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xda || marker === 0xd9) break;
      const segmentLength = buffer.readUInt16BE(offset + 2);
      if (segmentLength < 2) break;
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      }
      offset += 2 + segmentLength;
    }
  }
  throw new Error(`无法读取图片尺寸：${filePath}`);
}

export {
  POSTER_DEMO_NOTION,
  POSTER_FIXED_TIME,
  POSTER_JPEG_QUALITY,
  POSTER_LOCALE,
  POSTER_LOGOS_DIR,
  POSTER_LOGO_SPRITE,
  POSTER_PINNED_SITE_COUNT,
  POSTER_TIMEZONE,
  POSTER_VIEWPORTS,
  SITE_ICON_BY_HOST,
  applyPosterDemoConfig,
  applyPosterSiteIconMapping,
  buildPosterSheetHtml,
  readImageSize,
  renderPosterLogoSvg,
  resolvePosterIconDir,
  resolvePosterSiteIconFile,
  resolveSiteIconId,
};
export type { PosterImageSize, PosterLogoSprite, PosterSheetOptions };
