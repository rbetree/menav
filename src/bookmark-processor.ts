import { createLogger } from './lib/logging/logger.ts';
import type { ImportRunOutcome } from './lib/bookmarks/import-runner.ts';

const { runBookmarkImport } = require('./lib/bookmarks/import-runner.ts') as {
  runBookmarkImport: () => ImportRunOutcome;
};

const log = createLogger('import-bookmarks');

function main() {
  const outcome = runBookmarkImport();
  const { result } = outcome;

  if (result.status === 'skipped') {
    log.ok('未找到书签 HTML 文件，跳过导入', { dir: 'bookmarks' });
  } else if (result.status === 'succeeded') {
    log.ok('书签导入完成', {
      file: result.input?.file,
      valid: result.counts.valid,
      skipped: result.counts.skipped,
      truncated: result.counts.truncated,
      changed: result.changedFiles.length,
    });
  } else {
    for (const diagnostic of result.diagnostics) {
      log.error(diagnostic.message, diagnostic.path ? { path: diagnostic.path } : undefined);
      for (const step of diagnostic.steps || []) {
        console.error(`  ${step}`);
      }
    }
  }

  process.exitCode = outcome.exitCode;
}

if (require.main === module) {
  main();
}
