# 书签导入指南

> **先检查哪些链接可以公开。** 建议先在本地用一份 HTML 试导入，备份已有的 `config/user/pages/bookmarks.yml`，核对结果后把原始 HTML 移出仓库，再提交允许公开的配置。公开仓库推送过的原文件可能保留在 [Git 历史](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository) 中，后续删除无法消除这次公开。导航中的 `hidden` 只是界面不显示，页面数据仍在静态构建产物中，可以被直接访问或搜索。

## 本地试导

**前置**：已完成依赖安装（`npm ci`）；浏览器导出的标准 HTML 书签文件；想保留的现有配置已备份。

1. 备份已有书签页（首次导入可跳过）：

   ```bash
   cp config/user/pages/bookmarks.yml config/user/pages/bookmarks.backup.yml
   ```

2. 把**一份** HTML 文件放到 `bookmarks/` 顶层，运行导入：

   ```bash
   npm run import-bookmarks
   ```

   需要结果稳定、减少时间戳 diff 时，先设置环境变量再运行：bash 用 `MENAV_BOOKMARKS_DETERMINISTIC=1 npm run import-bookmarks`，PowerShell 先执行 `$env:MENAV_BOOKMARKS_DETERMINISTIC="1"` 再执行 `npm run import-bookmarks`。

3. 查看本次结果 `dev/bookmark-import-result.json`（`status`、`input`、`counts`、`outputs`、`changedFiles`、`configInitialized`、`diagnostics`），再运行 `npm run config:doctor` 与 `npm run build` 检查 `dist/`。

**成功标志**：结果文件 `status` 为 `succeeded`，`counts.valid` 大于 0，`config/user/pages/bookmarks.yml` 出现对应链接，`npm run build` 退出码为 0。

**失败恢复**：`status` 为 `failed` 或退出码非零时，输入、旧书签 YAML、导航与 `config/user/` 均保持原状。按 `diagnostics` 中的修复步骤处理（见下方「输入规则与失败处理」），或恢复备份文件后重试。命令行默认保留 `bookmarks/` 中的原输入，确认无误后可自行删除。

**撤销**：用备份覆盖回 `config/user/pages/bookmarks.yml`（以及 `site.yml` 的导航改动），或对已纳入 Git 的配置执行 `git checkout -- config/user/`。

> **重要说明**：`npm run dev` 与 `npm run dev:offline` **不会**自动处理书签文件。必须先手动运行 `npm run import-bookmarks`，再预览。这与 GitHub Actions 的自动处理流程不同。

## 输入规则与失败处理

CLI 与 GitHub Actions 使用同一套输入判断规则：

- 默认只接受 `bookmarks/` 目录顶层的**一个普通 HTML 文件**，扩展名 `.html` 不区分大小写。
- `bookmarks/` 不存在或没有 HTML 文件时视为无输入：CLI 返回状态 `skipped` 与退出码 `0`，不改动任何配置；工作流跳过导入相关安装步骤并继续正常构建。
- `bookmarks/` 下有多份 HTML、子目录中存在 HTML 候选、或目录内出现符号链接时直接报错并列出具体路径，不会推测合并顺序，也不会读取符号链接目标。
- 输入文件为空白、空 `<DL>` 或没有任何有效链接（名称与 URL 均非空）时导入失败，退出码非零。
- 导入失败时不会写入或删除任何文件：原输入、旧书签 YAML、导航配置与 `config/user/` 均保持原状；首次初始化在写入中途失败时会回滚并移除新建目录。
- 生成的配置会先在隔离目录中完成导航更新与配置校验，通过后才受控替换 `config/user/` 中的目标文件；已有配置只写入 `pages/bookmarks.yml` 与 `site.yml`，内容未变化时不产生 diff。
- 已有 `config/user/site.yml` 的 `navigation` 为内联（flow）写法（如 `navigation: [...]`）或不是数组时无法自动插入书签入口，命令会失败并打印手动修复步骤，按提示改成块序列写法并添加 `id: bookmarks` 条目后重跑即可。
- 命令行默认保留 `bookmarks/` 中的原输入文件；自动消费输入的逻辑只在 GitHub Actions 中执行，且仅在本次导入结果校验通过后移除本次处理的那一份输入。

## 导入结果文件

每次运行都会写入 `dev/bookmark-import-result.json`（`dev/` 已被 Git 忽略，可用环境变量 `MENAV_BOOKMARK_RESULT_FILE` 覆盖路径），包含：

- `status`：`skipped`（无输入）、`succeeded`（成功）或 `failed`（失败）
- `input`：受控相对文件名（如 `bookmarks/export.html`）、SHA-256 摘要与字节数
- `counts`：有效链接数 `valid`、跳过链接数 `skipped`（名称为空或 URL 为空白）、超限文件夹数 `truncated`（超过 4 层被截断）
- `outputs` 与 `changedFiles`：输出路径与本次实际写入的受控相对路径
- `configInitialized`：本次是否首次从 `config/_default/` 初始化 `config/user/`
- `diagnostics`：诊断代码、说明与人工修复步骤

下游只接受本次运行产生的 `succeeded` 标记，并校验路径范围、当前输入摘要与工作区基线提交；不依赖旧文件是否存在或内容是否变化。日志与结果文件不记录书签 URL、标题或原 HTML 内容。

## 配置加载优先级（完全替换）

书签页配置同样遵循完全替换策略：只选择一套配置目录加载，不把 `config/user/` 与 `config/_default/` 混合合并。

- 存在 `config/user/`：书签页配置位于 `config/user/pages/bookmarks.yml`（通常由导入脚本生成）
- 否则：使用 `config/_default/pages/bookmarks.yml`（默认示例）

> 一旦创建 `config/user/`，`config/_default/` 会被完全忽略，不会从默认配置兜底补齐缺失项。

## MarksVault 扩展集成

[MarksVault](https://github.com/rbetree/MarksVault) 浏览器扩展可与 MeNav 集成，实现书签自动同步：

> 它作为书签文件进入 MeNav 仓库的入口，负责把浏览器书签导出或推送为 HTML 文件并放入仓库的 `bookmarks/` 目录；后续解析、配置生成和站点构建仍由 MeNav 完成。

- **一键推送书签**：扩展把书签 HTML 文件推送到仓库的 `bookmarks/` 目录。
- **自动化处理**：GitHub Actions 检测到书签文件后自动运行导入脚本生成配置。
- **按结果清理**：仅在本次导入成功并通过结果校验后，才移除本次处理的那一份 HTML 文件；失败或并发变化时保留输入并停止提交。

## 本地可视化导入（预览与导出）

不想先把书签放进仓库时，可以先在本地浏览器预览、筛选并导出配置：

```bash
npm run import-preview            # 默认 http://127.0.0.1:4173/，可用 -- --port <端口>
```

流程与边界：

1. 在页面中选择浏览器导出的书签 HTML（或拖拽到页面）。文件只在本机浏览器内读取，解析在浏览器 Worker 中进行，可随时点击「取消解析」；超过 8 MB 或超过 10,000 条有效链接的文件会被拒绝。
2. 本机解析复用 `src/lib/bookmarks/parser-core.ts`，有效性判断、目录整理与重复判断由 `src/lib/bookmarks/import-rules.ts` 统一提供，CLI、管理台导入与本地预览共用同一套规则；超过 4 层的文件夹会提示「超限」并截断，名称为空、地址为空或非 http/https 的链接列为无效。
3. 勾选要导入的目录；重复项按完整 URL 比较（保留查询参数与片段），逐组展示所在文件夹与 URL，默认每组只保留第 1 条，可改为保留指定条目或全部保留。
4. 对照当前配置（`config/user/pages/bookmarks.yml`，没有 `config/user/` 时读 `config/_default/pages/bookmarks.yml`）预览差异：
   - 默认「合并到当前配置」：只新增，不覆盖现有地址；同名但地址不同的书签默认忽略，需勾选「允许替换同名书签」才会替换。
   - 可选「替换整个书签页」：以本次勾选结果为准，并列出将被移除的现有书签。
   - 每一条都会标为新增、替换、忽略（未勾选目录 / 重复 / 已存在 / 未允许替换）、保留或将移除。
5. 可先「备份当前配置」，再「下载 bookmarks.yml」或「下载配置包 .zip」。配置包包含完整 `config/user/`（替换后的书签页与补充了 `bookmarks` 导航的 `site.yml`）、`import-result.json`（沿用导入结果字段，仅作记录，不会被自动发布流程消费）和说明文件。
6. 也可以点击「应用到本地配置」由本机 CLI 进程校验并写入：写入前自动备份到 `dev/bookmark-import-backups/`，校验包含配置加载、站点模型与搜索索引；失败时不修改任何文件。应用后可点击「撤销上次应用」恢复到写入前的配置；页面内「重置选择」可撤销目录勾选、重复项选择与对比模式的调整。
7. 应用或解压配置包后，在仓库根目录运行 `npm run build` 构建站点；发布需另行触发。

隐私与安全边界：

- 本地服务只监听回环地址（默认 `127.0.0.1`），页面资源与 API 全部同源，并设置 `Content-Security-Policy` 限制为 `'self'`；页面不加载外部图片、图标、字体或脚本，不预取 favicon，不上传书签内容。
- 导入的 HTML 只作为文本解析，不作为活页面插入；页面输出所有书签内容前都会转义。
- 本地服务拒绝非回环 Host 与跨源 POST；应用/撤销只写入 `config/user/` 与 `dev/bookmark-import-backups/`。
- MarksVault 扩展仍是仓库自动导入的入口；本地预览不直接推送后台，也不替代发布流程。

## 支持的浏览器与格式要求

支持 Chrome、Firefox、Edge、Safari 等导出的标准 HTML 书签文件：

- 文件格式：HTML，UTF-8 编码，包含 `<DL>`、`<DT>`、`<A>` 标签的标准书签结构。
- 文件大小：建议不超过 5MB（约数千个书签）。
- 支持文件夹内书签与根路径书签（自动归入「根目录书签」分类，位于所有分类之前，使用 `fas fa-star`）。
- 空文件夹会被忽略；名称为空或 URL 为空的链接会被跳过并计入结果文件的 `skipped`。

## 文件处理机制

书签处理器（`src/bookmark-processor.ts`）与 `src/lib/bookmarks/` 模块完成以下处理：

1. **解析文件结构**：读取书签 HTML，解析层次并提取文件夹与链接。
2. **分类提取**：把书签文件夹转换为网站分类，提取 URL、标题与添加日期。
3. **图标分配**：按 URL 自动匹配 Font Awesome 图标；`icons.mode: favicon` 时页面通常优先显示站点 favicon，配置里的 `icon` 用于回退或 `manual` 模式（见 [配置指南](configuration.md#外部请求与隐私)）。
4. **配置生成**：生成符合 MeNav 格式的 YAML，按层级组织分类与链接，写入 `config/user/pages/bookmarks.yml` 并在需要时补入 `navigation` 的 `bookmarks` 项。

## 隐私与发布边界

- **Git 历史仍可能保留已删除的 HTML**：工作流只从当前提交中移除已处理的输入文件，之前的提交历史中仍能找到原始 HTML。不要用「删除文件」来撤回已经推送过的敏感书签。
- **隐藏条目不等同于访问控制**：`hidden` 只是界面不显示，页面数据仍在静态构建产物中，可以被直接访问或搜索。敏感书签应留在公开仓库与构建之外。
- **外部 favicon 可能暴露域名**：`icons.mode: favicon` 会向 favicon 服务请求图标，可能把书签域名发送给第三方；敏感站点可改用 `icons.mode: manual` 或先移除相关条目。
- **敏感书签先本地筛选**：推送到公开仓库前，先在本地导出、筛选并删除不希望公开的条目，再放入 `bookmarks/` 并运行导入确认结果。
- 本地可视化导入复用结果定义生成 `import-result.json` 记录，详见[本地可视化导入（预览与导出）](#本地可视化导入预览与导出)。
