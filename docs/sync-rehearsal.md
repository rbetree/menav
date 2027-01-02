# 个人仓库同步演练

个人配置仓库从公开仓库同步上游更新时，过去使用 `git merge --strategy-option theirs` 并在冲突时整体接受上游改动，失败后还会直接 `git pull --rebase && git push`。这些做法会静默覆盖用户配置、内容与资源。本仓库提供可复用的同步演练脚本、保护范围模板和工作流模板，个人仓库只作为后续采用方。

演练只使用临时 git 仓库与虚构目录，不访问真实外网，也不改动任何真实个人仓库。

## 文件

| 路径                                              | 用途                                           |
| ------------------------------------------------- | ---------------------------------------------- |
| `scripts/sync-rehearsal.ts`                       | 演练、校验、发布与回退脚本（可复用库 + CLI）   |
| `scripts/templates/personal-sync/protection.json` | 保护范围、生成资产与验证步骤模板               |
| `scripts/templates/personal-sync/sync.yml`        | 个人仓库同步工作流模板（后续由维护者复制采用） |
| `test/sync-rehearsal.node-test.ts`                | 隔离临时仓库中的场景测试                       |
| `test/helpers/sync-rehearsal-fixture.ts`          | 虚构公开仓库、个人仓库与本地 bare 远端的构造器 |

## 保护范围与生成资产

`protection.json` 显式列出两类路径，匹配规则支持 `**`、`*` 与 `?`：

| 类别     | 路径                                                                                                                                                                                                     | 说明                               |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 受保护   | `config/user/**`                                                                                                                                                                                         | 用户配置，Menav 会整体替换默认配置 |
| 受保护   | `content/**`                                                                                                                                                                                             | 内容页 Markdown                    |
| 受保护   | `assets/**`                                                                                                                                                                                              | 图标、Logo 等自有源资源            |
| 受保护   | `public/**`                                                                                                                                                                                              | public 自有资源                    |
| 受保护   | `.github/workflows/sync.yml`                                                                                                                                                                             | 个人同步工作流                     |
| 生成资产 | `public/assets/**`、`public/script.js`、`public/search-index.json`、`public/favicon.ico`、`public/menav-config.json`、`public/pinyin-match.js`、`public/menav.svg`、`public/.menav-snapshot-assets.json` | 构建生成，不计入保护摘要与备份     |
| 生成资产 | `dist/**`、`dev/**`                                                                                                                                                                                      | 构建输出与同步缓存，不在保护范围内 |

生成资产优先于受保护路径：`public/**` 命中受保护，但其中生成的 `public/assets/**` 等会被排除。上游对受保护路径的修改只有在该文件升级前与共同祖先一致（用户未改动）时才允许跟随；用户改动过的文件被上游改写或删除会作为违规停止并回滚。

## 演练流程

`rehearseSync` 与 CLI 按以下顺序执行：

1. 校验个人仓库工作区干净、位于分支上，备份目录与报告文件必须位于仓库之外。
2. 拉取上游指定分支，记录升级前提交、上游提交和受保护内容摘要（路径 + 每个文件的 SHA-256 汇总）。
3. 把受保护文件复制到仓库外备份目录，并写入 `manifest.json`（含升级前提交与摘要）。
4. 创建临时分支 `sync-rehearsal/<UTC 时间>`，使用普通 `git merge --no-ff` 合并上游，不指定偏向任一侧的策略。
5. 任何合并冲突都停止并保留现场：不 abort、不 reset、不推送，原分支保持升级前提交；报告区分受保护冲突与普通冲突。受保护文件冲突时，用户原内容保留在冲突文件和备份中。
6. 合并成功后核对受保护内容：升级前文件要么内容不变，要么仅当用户未改动时跟随上游更新；否则回滚并报告。
7. 依次验证：
   - `diff`：合并前记录上游预览差异（`diff.upstreamPreview`），合并后记录升级前提交到合并提交的变更文件与统计；
   - `config`：解析 `config/user/**/*.{yml,yaml}`，要求每个文件可解析且包含对象；
   - `build`：运行模板中的构建命令（默认 `npm run build`）；
   - `bookmarks`：构建产物 `dist/index.html` 含书签页标记（`data-page-template="bookmarks"` 等）；
   - `search`：`dist/search-index.json` 为 schemaVersion 1、条目非空且含 `bookmarks` 页条目；
   - 构建后复查受保护摘要未被验证过程改写。
8. 验证失败：不发布，回滚到升级前提交并恢复备份，核对内容摘要与升级前一致。
9. 验证通过：记录已验证的确切提交。传入 `--publish <remote>` 时，先确认远端目标分支仍指向升级前提交，再只推送该确切提交；未传入时切回原分支并保留临时分支供检查。
10. 发布失败（远端已变化或推送失败）同样回滚，不留下半完成状态。

## 命令

```bash
npm run sync:rehearsal -- \
  --repo <个人仓库目录> \
  --upstream <公开仓库地址或 git remote 名> \
  --upstream-branch main \
  --branch main \
  --backup-dir <仓库外备份目录> \
  --report <仓库外报告文件> \
  --publish origin
```

常用选项：

- `--protection <file>`：保护范围模板，默认 `scripts/templates/personal-sync/protection.json`。
- `--json`：向标准输出打印完整 JSON 报告。
- `--backup-dir` 默认在系统临时目录；备份与报告不允许放在仓库内。
- `--publish <remote>` 只在验证全部通过后推送验证过的提交 SHA，不使用分支名推送。

退出码：

| 退出码 | 状态                               | 含义                                           |
| ------ | ---------------------------------- | ---------------------------------------------- |
| 0      | `verified`                         | 合并与验证通过（请求发布时已推送）             |
| 2      | `conflict` / `protected-violation` | 合并冲突或受保护内容被改写，已停止，需人工处理 |
| 3      | `verification-failed`              | 验证失败，已回滚到升级前提交                   |
| 4      | `publish-failed`                   | 发布失败，已回滚                               |
| 1      | `merge-failed`                     | 拉取、合并或参数错误，未改动原分支             |

报告字段包含 `preUpgrade`（升级前提交、上游提交、受保护摘要与文件列表）、`backup`、`merge`、`diff`、`verification.steps`（构建、搜索、书签页等逐步结果）、`publish`、`rollback`（回退目标提交、备份目录、回退命令与摘要核对）和 `verifiedCommit`。

## 回到上次可用版本

- 脚本内自动回退：验证或发布失败时自动执行，报告 `rollback.performed = true`。
- 手工回退：使用 `restoreLastGood({ repoDir, backupDir, manifest })`（或在个人仓库按报告中的 `rollback.command` 执行 `git reset --hard <升级前提交>` 后用备份目录的 `files/` 恢复受保护文件）。该操作只影响本地仓库，远端仍保留已验证提交，需要时按维护者流程另行处理。

## 定时竞态

`scripts/templates/personal-sync/sync.yml` 做了三件事：

- 定时改为 `30 3 * * *`（UTC），与公开仓库 `deploy.yml` 的 `0 2 * * *` 错开；
- 使用 `concurrency`（`group: personal-repo-sync`，`cancel-in-progress: false`）避免多个同步同时运行；
- 只通过脚本推送通过验证的确切提交 SHA，不在合并失败或验证失败后推送。

如果个人仓库另有部署工作流，采用时把它的并发组与本模板对齐或继续错开定时，避免同一时段写 `main`。

## 场景与测试

`test/sync-rehearsal.node-test.ts` 在临时目录构造虚构公开仓库、个人仓库和本地 bare 远端，覆盖：

- 保护范围与生成资产区分、内容摘要计算；
- 无冲突升级：临时分支合并、配置/构建/书签页/搜索验证、以验证提交发布、回退记录与摘要保存；
- 用户修改同一文件冲突：停止、保留冲突现场、用户内容留在冲突文件与备份、不发布；
- 新增本地资源：受保护的新资源在升级后保留并计入摘要与备份；
- 验证失败后重试：不发布、回滚到上次可用版本、重试通过后发布；
- 回到上次可用版本：`restoreLastGood` 恢复升级前提交与内容摘要；
- 备份不进仓库：仓库内备份/报告路径被拒绝，脏工作区被拒绝；
- 工作流模板：无偏向任一侧策略、无失败后推送、错峰定时与并发控制；
- CLI 入口：成功返回 0、冲突返回 2 并写出报告。

## 个人仓库后续采用步骤

以下步骤只供维护者按流程执行，本次未在真实仓库操作：

1. 合并本仓库改动到公开仓库 `main`。
2. 在个人仓库先走一次人工 PR：合并公开 `main`，确认 `scripts/sync-rehearsal.ts` 与 `scripts/templates/personal-sync/` 已进入个人仓库。
3. 把 `scripts/templates/personal-sync/sync.yml` 复制为个人仓库的 `.github/workflows/sync.yml`，按个人仓库部署工作流核对并发组与定时。
4. 确认个人仓库 Actions 的 `contents: write` 权限可推送 `main`（必要时配置分支保护例外或使用专用令牌）。
5. 手动触发一次 `workflow_dispatch`，检查报告与备份位置（`runner.temp` 下，不进仓库）；通过后再启用定时。
6. 首次真实同步若出现受保护冲突，按报告列出的文件人工合并，或使用报告中的回退命令恢复升级前提交。

## 未在本次验证的范围

- 真实个人仓库与真实 GitHub Actions 运行；
- 真实 `npm run build` 在个人仓库配置下的耗时与输出（本次测试使用虚构构建脚本验证流程）；
- 个人仓库部署工作流的具体并发组配置。
