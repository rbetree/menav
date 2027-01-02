'use strict';

const SECRET_ENV_KEY_PATTERN =
  /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|API_KEY|APIKEY|AUTH)/i;
const MIN_SECRET_LENGTH = 6;

const TEXT_PATTERNS = [
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]'],
  [/(\bauthorization\s*:\s*(?:bearer|token|basic)\s+)[^\s"']+/gi, '$1[REDACTED]'],
  [
    /([?&](?:token|access_token|auth|key|api_key|secret|password|sig|signature)=)[^&\s"']+/gi,
    '$1[REDACTED]',
  ],
  [
    /(\b(?:token|secret|password|passwd|api_key|apikey)\s*[=:]\s*["']?)[^\s"',;&]+/gi,
    '$1[REDACTED]',
  ],
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@'],
];

function collectSecretEnvValues(env) {
  if (!env || typeof env !== 'object') return [];
  const values = new Set();
  Object.keys(env).forEach((key) => {
    if (!SECRET_ENV_KEY_PATTERN.test(key)) return;
    const value = env[key];
    if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) return;
    values.add(value);
  });
  return [...values].sort((left, right) => right.length - left.length);
}

function redactText(value, env) {
  let text = value === undefined || value === null ? '' : String(value);

  collectSecretEnvValues(env).forEach((secret) => {
    text = text.split(secret).join('[REDACTED]');
  });

  TEXT_PATTERNS.forEach(([pattern, replacement]) => {
    text = text.replace(pattern, replacement);
  });

  return text;
}

function redactValue(value, env) {
  if (typeof value === 'string') return redactText(value, env);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, env));
  if (value && typeof value === 'object') {
    const result = {};
    Object.keys(value).forEach((key) => {
      result[key] = redactValue(value[key], env);
    });
    return result;
  }
  return value;
}

module.exports = { redactText, redactValue };
