import type { D1Database } from '@cloudflare/workers-types';

/** Worker 配置；密钥通过 wrangler secret 设置。 */
export interface Env {
  DB: D1Database;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  TEAM_DOMAIN: string;
  POLICY_AUD: string;
  CF_ACCOUNT_ID: string;
  CF_PAGES_PROJECT: string;
  CF_API_TOKEN: string;
  BUILD_TOKEN: string;
  /** 只在本地 .dev.vars 设置；生产必须配置 Access。 */
  ALLOW_INSECURE_DEV: string;
  /** 可选管理员邮箱白名单，逗号分隔；未设置时不启用二次校验。 */
  ADMIN_EMAILS?: string;
  /** 可选定时重建开关，设为 '1' 且配置 cron 触发器时生效；默认关。 */
  SCHEDULED_REBUILD?: string;
}
