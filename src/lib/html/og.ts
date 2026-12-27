import { resolveSnapshotAssetReference } from '../../shared/snapshot-assets.ts';

const DEFAULT_OG_IMAGE_PATH = 'assets/preview_dark.png';

type OgImageMetaOptions = {
  isSnapshot?: boolean;
  snapshotAssets?: Record<string, string>;
  fileExists?: (source: string) => boolean;
};

type SiteOgLike = {
  url?: unknown;
  og?: {
    image?: unknown;
    url?: unknown;
    type?: unknown;
  };
};

function parseHttpUrl(value: unknown): URL | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch (error) {
    return null;
  }
}

/** 站点/OG URL 同时作为 canonical 与相对分享图的解析基准；只接受完整 http/https 地址。 */
function resolveCanonicalUrl(value: unknown): string {
  const raw = String(value ?? '').trim();
  return parseHttpUrl(raw) ? raw : '';
}

function resolveOgImageBaseUrl(value: unknown): string {
  const url = parseHttpUrl(value);
  if (!url) return '';
  url.search = '';
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.toString();
}

/**
 * 分享图必须是完整 http/https 地址。显式绝对地址原样保留；本地相对路径只在
 * 配置了有效站点/OG URL 时按站点目录解析，避免输出抓取端无法解析的相对 URL。
 */
function resolveOgImageUrl(image: unknown, baseUrl: unknown): string {
  const raw = String(image ?? '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) {
    return parseHttpUrl(raw) ? raw : '';
  }
  if (/^\/\//.test(raw)) {
    const base = resolveOgImageBaseUrl(baseUrl);
    if (!base) return '';
    try {
      const resolved = new URL(raw, base);
      return resolved.protocol === 'http:' || resolved.protocol === 'https:'
        ? resolved.toString()
        : '';
    } catch (error) {
      return '';
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return '';
  const base = resolveOgImageBaseUrl(baseUrl);
  if (!base) return '';
  const relative = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\//, '');
  if (!relative) return '';
  try {
    const resolved = new URL(relative, base);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return '';
    return resolved.toString();
  } catch (error) {
    return '';
  }
}

function resolveOgImageMeta(site: SiteOgLike, options: OgImageMetaOptions = {}): string {
  const configured = String(site?.og?.image ?? '').trim();
  const image = configured || DEFAULT_OG_IMAGE_PATH;
  const baseUrl = site?.og?.url || site?.url || '';

  if (/^https?:\/\//i.test(image)) {
    return resolveOgImageUrl(image, '');
  }
  if (/^\/\//.test(image) || /^[a-z][a-z0-9+.-]*:/i.test(image)) {
    return resolveOgImageUrl(image, baseUrl);
  }

  const reference = resolveSnapshotAssetReference(image);
  if (!reference) return '';
  if (options.isSnapshot) {
    if (
      !options.snapshotAssets ||
      !Object.prototype.hasOwnProperty.call(options.snapshotAssets, reference.destination)
    ) {
      return '';
    }
  } else if (!options.fileExists || !options.fileExists(reference.source)) {
    return '';
  }
  return resolveOgImageUrl(image, baseUrl);
}

export { DEFAULT_OG_IMAGE_PATH, resolveCanonicalUrl, resolveOgImageMeta, resolveOgImageUrl };
export type { OgImageMetaOptions, SiteOgLike };
