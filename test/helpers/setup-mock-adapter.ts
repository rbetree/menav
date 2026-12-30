const { createResult } = require('../../scripts/lib/setup/result.cjs');
const { discoverCommon } = require('../../scripts/lib/setup/discover.cjs');

// 模拟平台：用内存中的 resources 充当“服务端事实”，验证断网/超时后按事实续跑且不重复创建
function createMockPlatformAdapter(platform) {
  return {
    id: 'mock-platform',
    supportsPlan: true,
    supportsApply: true,
    async discover(ctx) {
      const common = discoverCommon(ctx.repoRoot, ctx.env);
      return {
        ...common,
        identity: {
          repository: 'mock/site',
          branch: 'main',
          account: 'tester',
          projectId: 'mock/site',
        },
      };
    },
    async plan(ctx, discovery) {
      return {
        result: createResult({
          target: 'mock-platform',
          mode: 'plan',
          status: 'ok',
          operationId: ctx.operationId,
          steps: discovery.steps,
          changes: [
            {
              kind: 'create_resource',
              resource: 'mock-resource-1',
              description: '创建模拟资源',
              requiresAuthorization: true,
            },
          ],
          url: null,
          built: false,
          deployed: false,
          verification: { status: 'not_run' },
          nextAction: '确认后执行',
        }),
        exitCode: 0,
      };
    },
    async apply(ctx, discovery) {
      const steps = discovery.steps.map((step) => ({ ...step }));
      const changes = [];
      const skipped = [];
      const pushStep = (name, status, detail) => {
        const entry = { name, status };
        if (detail) entry.detail = detail;
        steps.push(entry);
        ctx.recordStep(name, status, detail);
      };

      const existing = platform.resources.find((resource) => resource.id === 'mock-resource-1');
      if (existing) {
        pushStep('create_resource', 'skipped', '服务端已存在该资源，跳过创建');
        skipped.push({ name: 'create_resource', reason: '服务端已存在该资源' });
      } else if (platform.failCreate) {
        pushStep('create_resource', 'failed', '模拟创建时断网');
        return {
          result: createResult({
            target: 'mock-platform',
            mode: 'apply',
            status: 'network_error',
            operationId: ctx.operationId,
            steps,
            changes,
            skipped,
            nextAction: '检查服务端事实后重试',
            retryable: true,
            error: { code: 'network_error', message: '模拟创建时断网', retryable: true },
          }),
          exitCode: 5,
        };
      } else {
        platform.resources.push({ id: 'mock-resource-1', kind: 'resource' });
        platform.createCount += 1;
        ctx.recordResource({ kind: 'resource', id: 'mock-resource-1' });
        pushStep('create_resource', 'ok', '创建 mock-resource-1');
        changes.push({
          kind: 'create_resource',
          resource: 'mock-resource-1',
          description: '创建模拟资源',
          requiresAuthorization: true,
        });
      }

      if (platform.failVerifyOnce) {
        platform.failVerifyOnce = false;
        pushStep('verify', 'failed', '模拟核对超时');
        return {
          result: createResult({
            target: 'mock-platform',
            mode: 'apply',
            status: 'timeout',
            operationId: ctx.operationId,
            steps,
            changes,
            skipped,
            nextAction: '先查服务端事实再续跑',
            retryable: true,
            error: { code: 'timeout', message: '模拟核对超时', retryable: true },
          }),
          exitCode: 7,
        };
      }

      pushStep('verify', 'ok', '验证通过');
      return {
        result: createResult({
          target: 'mock-platform',
          mode: 'apply',
          status: 'ok',
          operationId: ctx.operationId,
          steps,
          changes,
          skipped,
          url: 'https://mock.example/site/',
          built: true,
          deployed: true,
          verification: { status: 'verified' },
          nextAction: null,
          retryable: false,
        }),
        exitCode: 0,
      };
    },
  };
}

module.exports = { createMockPlatformAdapter };
