'use strict';

// 退出码按技术方案固定：0 完成，2 参数或配置错误，3 等待身份或授权，4 目标冲突，
// 5 执行失败，6 验证失败，7 超时或中断待核实。
const EXIT_CODES = {
  OK: 0,
  INVALID: 2,
  NEEDS_AUTH: 3,
  CONFLICT: 4,
  FAILED: 5,
  VERIFICATION_FAILED: 6,
  PENDING: 7,
};

const STATUS_EXIT_CODES = {
  ok: EXIT_CODES.OK,
  ready: EXIT_CODES.OK,
  partial: EXIT_CODES.OK,
  stopped: EXIT_CODES.OK,
  invalid: EXIT_CODES.INVALID,
  unsupported: EXIT_CODES.INVALID,
  needs_auth: EXIT_CODES.NEEDS_AUTH,
  conflict: EXIT_CODES.CONFLICT,
  target_not_found: EXIT_CODES.CONFLICT,
  failed: EXIT_CODES.FAILED,
  network_error: EXIT_CODES.FAILED,
  verification_failed: EXIT_CODES.VERIFICATION_FAILED,
  timeout: EXIT_CODES.PENDING,
  interrupted: EXIT_CODES.PENDING,
};

function exitCodeForStatus(status) {
  if (Object.prototype.hasOwnProperty.call(STATUS_EXIT_CODES, status)) {
    return STATUS_EXIT_CODES[status];
  }
  return EXIT_CODES.FAILED;
}

module.exports = { EXIT_CODES, STATUS_EXIT_CODES, exitCodeForStatus };
