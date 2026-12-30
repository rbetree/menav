import fs from 'node:fs';
import path from 'node:path';

import { ConfigError } from '../errors.ts';
import { createLogger } from '../logging/logger.ts';
import {
  diagnoseConfigDirectory,
  formatConfigDiagnostic,
  getConfigDiagnosticErrors,
} from './diagnostics.ts';

type InitTemplate = 'default' | 'minimal';

type InitResult = {
  initialized: boolean;
  source: 'existing' | '_default' | 'minimal' | 'empty';
  template: InitTemplate;
};

type InitOptions = {
  template?: InitTemplate;
};

const log = createLogger('config:init');

const CONFIG_USER_DIR = 'config/user';
const CONFIG_DEFAULT_DIR = 'config/_default';
const CONFIG_MINIMAL_TEMPLATE_DIR = path.join('config', 'templates', 'minimal');
const USER_SITE_YML = path.join(CONFIG_USER_DIR, 'site.yml');
const DEFAULT_SITE_YML = path.join(CONFIG_DEFAULT_DIR, 'site.yml');

function assertTemplateValid(templateDir: string, label: string): void {
  // 模板自身的诊断只检查模板目录，不把仓库根目录的旧版配置算进来
  const errors = getConfigDiagnosticErrors(
    diagnoseConfigDirectory(templateDir, { rootDir: templateDir })
  );
  if (errors.length === 0) return;

  throw new ConfigError(
    `${label}校验失败`,
    errors.flatMap((item) => formatConfigDiagnostic(item).split('\n'))
  );
}

function ensureUserConfigInitialized(options: InitOptions = {}): InitResult {
  const template: InitTemplate = options.template ?? 'default';

  if (fs.existsSync(CONFIG_USER_DIR)) {
    return { initialized: false, source: 'existing', template };
  }

  if (template === 'minimal') {
    if (!fs.existsSync(CONFIG_MINIMAL_TEMPLATE_DIR)) {
      throw new ConfigError('未找到最小个人模板目录', [
        `期望路径：${CONFIG_MINIMAL_TEMPLATE_DIR.split(path.sep).join('/')}`,
        '请确认仓库完整，或改用 npm run init-config 复制默认示例',
      ]);
    }
    assertTemplateValid(CONFIG_MINIMAL_TEMPLATE_DIR, '最小个人模板');
    fs.cpSync(CONFIG_MINIMAL_TEMPLATE_DIR, CONFIG_USER_DIR, { recursive: true });
    log.info('config/user 不存在，已从最小个人模板初始化（仅含常用与书签）');
    return { initialized: true, source: 'minimal', template };
  }

  if (fs.existsSync(CONFIG_DEFAULT_DIR)) {
    assertTemplateValid(CONFIG_DEFAULT_DIR, '默认示例配置');
    fs.cpSync(CONFIG_DEFAULT_DIR, CONFIG_USER_DIR, { recursive: true });
    log.info('config/user 不存在，已从 config/_default 初始化用户配置（完全替换策略）');
    return { initialized: true, source: '_default', template };
  }

  fs.mkdirSync(CONFIG_USER_DIR, { recursive: true });
  log.warn('未找到 config/_default，已创建空的 config/user；建议补齐 site.yml 与 pages/*.yml');
  return { initialized: true, source: 'empty', template };
}

function ensureUserSiteYmlExists(): boolean {
  if (fs.existsSync(USER_SITE_YML)) {
    return true;
  }

  // 已有 config/user/ 时绝不静默补齐，避免把示例配置混入用户的完全替换目录
  if (fs.existsSync(CONFIG_USER_DIR)) {
    log.warn(
      '检测到 config/user/ 但缺少 site.yml；不会从 config/_default 静默补齐，请运行 npm run config:doctor 查看修复片段'
    );
    return false;
  }

  if (fs.existsSync(DEFAULT_SITE_YML)) {
    fs.mkdirSync(CONFIG_USER_DIR, { recursive: true });
    fs.copyFileSync(DEFAULT_SITE_YML, USER_SITE_YML);
    log.info('未找到 config/user/site.yml，已从 config/_default/site.yml 复制');
    return true;
  }

  log.warn(
    '未找到可用的 site.yml，无法自动更新导航；请在 config/user/site.yml 添加 navigation（含 id: bookmarks）'
  );
  return false;
}

export { ensureUserConfigInitialized, ensureUserSiteYmlExists };
export type { InitResult, InitTemplate };
