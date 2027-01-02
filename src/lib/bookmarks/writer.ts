const fs = require('node:fs') as typeof import('node:fs');
const { upsertBookmarksNavText } = require('./nav.ts') as {
  upsertBookmarksNavText: (raw: string) => {
    content: string;
    result: UpsertBookmarksNavResult;
  };
};
import type { UpsertBookmarksNavResult } from './nav.ts';

function upsertBookmarksNavInSiteYml(siteYmlPath: string): UpsertBookmarksNavResult {
  try {
    const raw = fs.readFileSync(siteYmlPath, 'utf8');
    const { content, result } = upsertBookmarksNavText(raw);
    if (!result.updated) return result;
    fs.writeFileSync(siteYmlPath, content, 'utf8');
    return result;
  } catch (error) {
    return { updated: false, reason: 'error', error };
  }
}

export { upsertBookmarksNavInSiteYml };
export type { UpsertBookmarksNavResult };
