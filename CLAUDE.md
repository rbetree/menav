# MeNav 项目约定

## 仓库分工

| 仓库                 | GitHub                                     | 本地                    |
| -------------------- | ------------------------------------------ | ----------------------- |
| 主仓库（公开）       | `https://github.com/rbetree/menav`         | `D:/CODE/menav`         |
| 个人配置仓库（私有） | `https://github.com/rbetree/menav-private` | `D:/CODE/menav-private` |

- 所有代码、文档和配置改动先在主仓库完成，走 GitHub Flow：短分支 → PR → `main`（见 `.github/CONTRIBUTING.md`）。
- 个人配置仓库只保存私有配置和部署，不直接修改。
- 主仓库合并到 `main` 后，再把 `main` 同步到个人配置仓库。

## 操作确认

- `git push`、创建或合并 PR、部署等远程操作，必须先向用户确认，不能自行执行。

## 分支与合并

- 停用 `dev`，切纯 GitHub Flow：`main` 永远保持可部署状态。
- 所有改动从最新的 `main` 切短分支，命名 `feat/<主题>`、`fix/<主题>`、`docs/<主题>`、`chore/<主题>`，一个分支只做一件事。
- 通过 PR 合回 `main`，不直接向 `main` 提交；合并后删除短分支。
- 发布流程：PR 合并到 `main` 即触发 Pages 部署和镜像发布。
- 合并到 `main` 前确认 PR 的 CI 通过。`main` 的 push 会触发 `deploy.yml`、`docker-ghcr.yml` 和 `codeql.yml`。

## 提交前检查

- 改动完成后至少运行 `npm run check`。
- 涉及 workers 时，额外运行 `npm --prefix workers run check` 和 `npm run backend:test`。

## 依赖与安全

- 常规版本更新由维护者手动进行，走短分支 → PR → `main`；Dependabot 只处理安全更新。
- Dependabot 安全更新指向仓库默认分支 `main`；合并前确认 CI 通过，无法自动修复时开短分支手动处理。
- 安全告警修复后复查 `npm audit --omit=dev --audit-level=high` 和 `npm --prefix workers audit --omit=dev --audit-level=high`。
