'use strict';

const { redactText, redactValue } = require('./redact.cjs');

function formatHumanResult(result) {
  const lines = [];
  lines.push(`目标: ${result.target || '-'}`);
  lines.push(`模式: ${result.mode || '-'}${result.action ? `（${result.action}）` : ''}`);
  lines.push(`状态: ${result.status}`);
  if (result.operationId) lines.push(`操作: ${result.operationId}`);
  if (Array.isArray(result.steps) && result.steps.length > 0) {
    lines.push(
      `步骤: ${result.steps
        .map((step) => `${step.name}=${step.status}${step.detail ? `（${step.detail}）` : ''}`)
        .join('；')}`
    );
  }
  if (Array.isArray(result.changes) && result.changes.length > 0) {
    lines.push(
      `变更: ${result.changes
        .map(
          (change) =>
            `${change.kind}${change.resource ? ` ${change.resource}` : ''}${change.description ? `：${change.description}` : ''}`
        )
        .join('；')}`
    );
  }
  if (Array.isArray(result.skipped) && result.skipped.length > 0) {
    lines.push(
      `跳过: ${result.skipped.map((item) => `${item.name}（${item.reason}）`).join('；')}`
    );
  }
  if (Array.isArray(result.risks) && result.risks.length > 0) {
    lines.push(`风险: ${result.risks.join('；')}`);
  }
  if (
    result.verification &&
    result.verification.status &&
    result.verification.status !== 'not_run'
  ) {
    lines.push(`验证: ${result.verification.status}`);
    (result.verification.checks || []).forEach((check) => {
      lines.push(`  - ${check.name}: ${check.status}${check.detail ? `（${check.detail}）` : ''}`);
    });
  }
  if (result.url) lines.push(`地址: ${result.url}`);
  if (result.nextAction) lines.push(`下一步: ${result.nextAction}`);
  if (result.error && result.error.message) lines.push(`错误: ${result.error.message}`);
  return lines.join('\n');
}

function createOutput({ json, stdout, stderr, env }) {
  let emitted = false;

  function write(stream, text) {
    stream.write(redactText(text, env));
  }

  return {
    json,
    log(level, message) {
      const line = `[${String(level).toUpperCase()}] setup: ${message}`;
      if (json || level === 'warn' || level === 'error') write(stderr, `${line}\n`);
      else write(stdout, `${line}\n`);
    },
    forward(chunk, isStderr) {
      const text = redactText(chunk, env);
      if (json) stderr.write(text);
      else (isStderr ? stderr : stdout).write(text);
    },
    writeText(text) {
      write(stdout, text);
    },
    emitResult(result) {
      if (emitted) return;
      emitted = true;
      const safe = redactValue(result, env);
      if (json) stdout.write(`${JSON.stringify(safe)}\n`);
      else stdout.write(`${formatHumanResult(safe)}\n`);
    },
    hasEmitted() {
      return emitted;
    },
  };
}

module.exports = { createOutput, formatHumanResult };
