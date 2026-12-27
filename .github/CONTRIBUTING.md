# 为 MeNav 做贡献

感谢你愿意为 MeNav 做贡献。本文说明开发环境、分支、提交、PR 与测试的约定。

## 开发环境

- Node.js >= 22.23.4
- 安装依赖：首次本地开发 `npm install`；CI/部署及已有 lockfile 的干净安装用 `npm ci`（不改 lockfile，避免噪音 diff）
- 本地开发：`npm run dev`
- 构建：`npm run build`
- 检查：`npm run check`（lint、单元测试、构建、审计、构建库、类型检查）
- 测试：`npm test`
- 格式化：`npm run format`

## 分支规范（GitHub Flow）

- `main` 永远保持可部署状态。
- 所有改动从最新的 `main` 切短分支，命名：`feat/<主题>`、`fix/<主题>`、`docs/<主题>`、`chore/<主题>`，小写、连字符分隔。
- 一个分支只做一件事，不把重构混进功能分支。
- 通过 Pull Request 合回 `main`，不直接推送 `main`。

## 提交规范（Conventional Commits 1.0.0）

遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/v1.0.0/)：

```
<type>[可选 scope]: <description>
```

常用 type：`feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`build`、`ci`、`chore`。

示例：

- `feat(backend): 增加发布核对`
- `fix(import): 修复书签导入失败`
- `docs(about): 更新项目结构说明`
- `chore(deps-dev): bump vite`

破坏性变更在 type/scope 后加 `!`，或在页脚写 `BREAKING CHANGE: <说明>`。

## Pull Request

- 大改动（新功能、架构调整、新依赖）先开 Issue 讨论方案；小修复可直接开 PR。
- 一个 PR 只做一件事，关联相关 Issue（如 `Closes #123`）。
- 填完整 PR 模板：改了什么、怎么测的。
- CI 必须绿了再请求 review。
- 界面改动附截图。

## Issue

- Bug 用 Bug 报告模板，写清复现步骤、期望与实际行为、部署方式与浏览器。
- 功能建议用功能建议模板，写清使用场景。
- 使用问题先查文档中心 `docs/`。

## 行为准则

本项目遵循 [Contributor Covenant](CODE_OF_CONDUCT.md)。
