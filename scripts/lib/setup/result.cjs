'use strict';

function createResult(fields) {
  const result = {
    schemaVersion: 1,
    target: fields.target === undefined ? null : fields.target,
    mode: fields.mode === undefined ? null : fields.mode,
  };

  if (fields.action) result.action = fields.action;
  result.status = fields.status;
  result.operationId = fields.operationId || null;
  result.steps = Array.isArray(fields.steps) ? fields.steps : [];
  result.changes = Array.isArray(fields.changes) ? fields.changes : [];
  result.skipped = Array.isArray(fields.skipped) ? fields.skipped : [];
  result.risks = Array.isArray(fields.risks) ? fields.risks : [];
  result.url = fields.url === undefined ? null : fields.url;
  result.built = fields.built === undefined ? false : fields.built;
  result.deployed = fields.deployed === undefined ? false : fields.deployed;
  result.verification = fields.verification || { status: 'not_run' };
  result.nextAction = fields.nextAction === undefined ? null : fields.nextAction;
  result.retryable = Boolean(fields.retryable);

  if (fields.error) {
    result.error = {
      code: fields.error.code || 'error',
      message: fields.error.message || '',
      retryable: Boolean(fields.error.retryable),
    };
  }

  return result;
}

module.exports = { createResult };
