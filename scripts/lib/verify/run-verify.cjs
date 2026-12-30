'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { EXIT_CODES } = require('../setup/exit-codes.cjs');
const { createOutput } = require('../setup/output.cjs');
const { createResult } = require('../setup/result.cjs');
const { parseVerifyArgs, verifyHelpText } = require('../setup/args.cjs');
const { verifySite } = require('./site-verifier.cjs');

function readPackageVersion(repoRoot) {
  try {
    const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    return typeof packageJson.version === 'string' ? packageJson.version : null;
  } catch {
    return null;
  }
}

async function runVerify(argv, options = {}) {
  const repoRoot = options.repoRoot || path.resolve(__dirname, '..', '..', '..');
  const env = options.env || process.env;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const args = Array.isArray(argv) ? argv : [];

  const parsed = parseVerifyArgs(args, { expectVersion: readPackageVersion(repoRoot) });
  const out = createOutput({
    json: parsed.ok && parsed.config ? parsed.config.json : args.includes('--json'),
    stdout,
    stderr,
    env,
  });

  if (!parsed.ok) {
    const result = createResult({
      target: 'site',
      mode: 'verify',
      status: 'invalid',
      steps: [],
      changes: [],
      url: null,
      built: null,
      deployed: false,
      verification: { status: 'not_run' },
      nextAction: '运行 npm run verify -- --help 查看用法',
      retryable: false,
      error: { code: 'invalid_arguments', message: parsed.error, retryable: false },
    });
    out.emitResult(result);
    return EXIT_CODES.INVALID;
  }
  if (parsed.help) {
    out.writeText(verifyHelpText());
    return EXIT_CODES.OK;
  }

  const { result, exitCode } = await verifySite(parsed.config, {
    fetchImpl: options.fetchImpl,
    browserCheck: options.browserCheck,
    env,
  });
  out.emitResult(result);
  return exitCode;
}

module.exports = { runVerify };
