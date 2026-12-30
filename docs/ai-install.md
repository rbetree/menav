# AI 安装指南

给能读写文件并执行终端命令的 AI 使用。人类操作步骤见 [安装与部署指南](install.md)。本文件只规定如何读取目标、识别已有环境、执行与验证；具体命令以 install.md 与 [动态后端手册](backend.md) 为准，不要凭记忆补充仓库里不存在的命令或配置项。

## 先判断目标

| 用户想做什么     | 只读这些章节                                           | 完成标准                                     |
| ---------------- | ------------------------------------------------------ | -------------------------------------------- |
| 本地预览、改配置 | 本文「本地预览」与 [配置指南](configuration.md)        | 首页与书签页可打开，能搜到指定链接，构建成功 |
| 发布静态站       | 本文「静态发布」与 [install.md](install.md)            | 实际线上地址可访问，页面与搜索正确           |
| 用网页编辑并发布 | 本文「Cloudflare 在线后台」与 [backend.md](backend.md) | 管理台可登录，首发后 `backend:verify` 通过   |
| 仅使用预构建镜像 | [install.md 的 Docker 章节](install.md#24-docker)      | 容器可访问，并说明镜像自带的是示例站         |
| 只导入书签       | [书签导入指南](bookmarks.md)                           | 输入只有一份，结果文件与预期一致             |

用户已经给出目标、仓库、平台、公开范围或授权时直接采用，不重复询问；只补问确实缺失且会改变操作的必要信息。

## 通用协议

### 1. 读取现状

- 核对当前目录、`git status --short --branch`、`git remote -v`、目标仓库与分支。保护现有改动，不自动重置、切换远端或删除文件；需要干净目录时另建副本。
- 检查工具：`node -v`、`npm -v`、`git --version`。建议 Node.js 24，最低版本以 `package.json` 的 `engines` 为准；使用预构建镜像时只检查 Docker。全局安装前说明命令并取得同意。
- 识别配置来源：存在 `config/user/` 时只读取这一套配置，不要删除重建，也不要修改 `config/_default/`；缺失文件先用 `npm run config:doctor` 诊断。只读相关章节，不加载无关文档。
- 需要 GitHub 操作时先运行 `gh auth status`；需要 Cloudflare 时先确认已有 MCP、API Token 或 Wrangler 登录状态。

### 2. 预检（写入之前）

列出并确认：将写入的位置（本地文件或目录、仓库分支、远程资源）、当前作用域（仅本地、个人仓库或组织）、预期线上 URL、需要的授权项。远程写入前给出完整命令或计划并等用户确认，包括 Fork、push、设置 Pages、触发工作流、创建资源、部署与写入密钥。同一目标可合并为一次计划，范围变化时重新确认。

### 3. 执行

- 命令以 install.md 与 backend.md 为准；不编造命令、配置字段或控制台步骤，不确定时查仓库文档或官方文档。
- 不要求用户把令牌、登录码或密码发到聊天。使用本机已授权的工具、受保护的环境变量或隐藏输入；不打印环境变量、不读取剪贴板、不把凭证写入仓库、日志或报告。
- 账号登录、组织审批与首次公开范围由用户控制；需要用户亲自完成时停下来说明具体步骤。
- 不提交真实 D1 ID、Access AUD、API Token、`workers/wrangler.jsonc`、`workers/.dev.vars` 或个人书签原文件。

### 4. 验证与交付

执行后报告：实际访问地址、已执行的校验与结果、变动清单（本地文件与远程资源）、失败阶段，以及安全重试步骤。没有浏览器时说明只验证了 HTTP 与产物；构建通过不等于已经上线。

## 本地预览

在空目录执行（已有 MeNav 目录时跳过前两行；已有依赖时 `setup` 会先验证再决定是否安装，不要盲目重装）：

```bash
git clone https://github.com/rbetree/menav.git
cd menav
npm run setup -- --target local
```

- `npm run setup -- --target local` 是新克隆的统一入口：缺少 `node_modules` 时执行 `npm ci`，已有可用依赖时跳过；`node_modules` 存在但不完整时停止并提示手动 `npm ci`，不会自动清空。随后构建并启动本地预览（等价于 `npm run dev:offline`）。已有 `config/user/` 不会被覆盖。
- 只读预检：`npm run --silent setup -- --target local --plan --json` 不安装、不写入，列出可继续与缺少的条件、预期变更和下一步。一次性构建校验：`npm run --silent setup -- --target local --build --json`。`--json` 时 stdout 只有一个 JSON 对象，日志在 stderr；经 npm 调用必须加 `--silent`。停止预览按 `Ctrl+C` 或关闭标准输入。
- 退出码：0 该模式完成，2 参数或配置错误，3 等待身份或授权，4 目标冲突，5 执行失败，6 验证失败，7 超时或中断待核实。错误结果包含 `retryable` 与 `nextAction`；中断后重跑会沿用已完成步骤。
- 从日志获取端口（默认 5173）。检查首页、`/?page=bookmarks` 与同目录的 `search-index.json`；默认示例在本地搜索输入 `zhihu` 应出现「知乎」，定制站改用实际页面 ID 与已有收藏。
- 只预览示例无需初始化。用户要修改内容时先停止预览，运行 `npm run init-config -- --template minimal`（新站推荐）或 `npm run init-config`（完整示例），再编辑 `config/user/pages/common.yml` 的第一条网站。已有 `config/user/` 时初始化不会覆盖。
- 修改后运行 `npm run config:doctor`、`npm run build`，检查 `dist/index.html`、`dist/404.html` 与 `dist/search-index.json`，再重启 `npm run setup -- --target local` 预览。需要刷新 RSS/GitHub 数据时运行 `npm run sync`。
- 只在用户要求时导入书签：确认 `bookmarks/` 顶层只有一份普通 HTML，备份已有 `config/user/pages/bookmarks.yml`，运行 `npm run import-bookmarks` 后检查 `dev/bookmark-import-result.json` 的 `status`、`counts` 与 `diagnostics`。失败或输出不符时停止，不要发布。提交前运行 `npm run check`。
- 失败恢复：Node 版本不符时切换 Node 24；端口被占用时加 `--port <端口>`（或设置 `PORT` / `MENAV_PORT`）；配置报错按 `config:doctor` 的修复片段处理；`npm ci` 失败先检查网络与 Node 版本再重试。

## 静态发布

### GitHub Pages

1. 先运行只读计划 `npm run --silent setup -- --target github-pages --plan --json`（可加 `--repo owner/name`、`--branch main`）。它只通过 `gh` 只读 API 检查登录账号、仓库写权限、是否为 MeNav 仓库、目标分支与当前提交、工作流状态、`ENABLE_GITHUB_PAGES` 与 Pages 来源，列出资源标识、可见性、预期变更、费用风险、跳过理由和需授权项，不写入任何远程资源。按退出码判断：0 计划可读，2 参数或配置错误，3 未登录或权限不足，4 目标不存在、同名冲突或禁用部署，5 网络失败（可重试），7 超时。计划可读不等于已部署。
2. 使用 `gh auth status` 检查登录；未登录时让用户完成浏览器授权。使用用户指定的仓库；新部署可在用户同意后用 `gh repo fork rbetree/menav --clone`，进入目标目录后再次核对远端，不把个人内容推到上游。
3. 确认仓库可见性、Pages 权限与站点访问范围（私有仓库也可能发布公开站点，见[官方说明](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages)）。检查 `ENABLE_GITHUB_PAGES` 是否为 `false`；为 `false` 时先确认是否有其他发布渠道，不要默认覆盖。检查待公开文件与书签，`hidden` 不限制访问。
4. 用户明确授权远程写入后，可运行 `npm run --silent setup -- --target github-pages --apply --json`（可加 `--repo`、`--branch`、`--wait-timeout`、`--poll-interval`、`--page`、`--query`；`ENABLE_GITHUB_PAGES=false` 时只有用户确认需要 Pages 才加 `--enable-pages`）。它会按服务端现状创建或切换 Pages 来源为 GitHub Actions、启用工作流、在目标分支触发 `Build and Deploy Site`、按追踪标识与 run ID 关联本次运行、等待并核对分支与提交、确认 `build` 与 `deploy` 作业成功，再用本次部署地址核验首页、页面、主题字体、索引、搜索、子路径资源、`menav-build.json` 与来源提交；`deploy` 作业缺失或跳过部署按失败处理，不报成上线。退出码 0 完成（含浏览器缺失时的 `partial`），2 参数错误，3 未登录或权限不足，4 冲突/错误分支/禁用部署，5 执行失败，6 验证失败（含过期产物），7 超时待核实。超时或失败后用相同参数重跑会续等或沿用同一运行，不重复创建或触发。
5. 未授权自动执行或需要手动处理时，按 [install.md 的 GitHub Pages 章节](install.md#21-github-pages推荐)：在 Actions 启用工作流（需要时执行 `gh workflow enable "Build and Deploy Site"`）；在已核实的目标仓库执行 `gh api "repos/{owner}/{repo}/pages"` 检查来源，已经是 `workflow` 时跳过，已存在且确认需要切换时用 `PUT`，确定站点尚未创建且有管理权限时用 `POST`，请求字段为 `build_type=workflow`，不要把权限或网络错误当作未创建。
6. 只部署示例时无需推送配置，可执行 `gh workflow run "Build and Deploy Site" --ref main`。发布个人配置时先检查暂存差异，取得授权后推送到目标仓库，等待自动部署；确认未触发才手动运行。
7. 手动运行时用 `gh run list --workflow "Build and Deploy Site" --branch main` 找到本次运行，按提交、触发方式与时间核对；`gh run watch <run-id> --exit-status` 等待完成，确认 `deploy` 作业成功。用 `gh api "repos/{owner}/{repo}/pages" --jq .html_url` 获取地址，保留项目子路径，再用 `npm run --silent verify -- --url <站点地址> --json` 复查首页、页面直达、索引、搜索、子路径资源、主题字体与 `menav-build.json`；`verify` 退出码 0 表示通过（含浏览器缺失时的 `partial` 部分验收），6 验证失败，7 超时待核实，`--require-browser` 可要求完整验收，`--expect-commit` 可核对来源提交。参考 [GitHub CLI](https://cli.github.com/manual/gh_run_watch) 与 [Pages API](https://docs.github.com/en/rest/pages/pages)。
8. 失败阶段对应处理：认证失败先补登录或权限；未触发按第 6 步手动运行；构建失败查看日志中的配置校验、书签导入或构建错误，修复后重跑；权限或网络错误不要当成资源不存在而重复创建；验证失败或过期产物稍后重跑 `verify` 复核；撤销方式见 install.md。

### 其他托管

- Vercel、Netlify、自有服务器与 Cloudflare Pages 静态直传按 [install.md 的静态发布章节](install.md#二静态发布形态一) 操作。使用第三方托管且不需要 GitHub Pages 时，在启用工作流的仓库设置 `ENABLE_GITHUB_PAGES=false`（对后续运行生效）。
- Cloudflare Pages 直传需要 `npm --prefix workers ci`、Wrangler 授权、干净工作区与本次构建的 `dist/`。核对项目类型后再使用 `npm run pages:create -- <项目名>` 与 `npm run pages:deploy -- <项目名>`；已有项目先核实，不重复创建。
- 这些平台的控制台字段与限制以平台当时的官方文档为准；本仓库未对每个平台逐项实测，不要写成已验证。

## Cloudflare 在线后台

1. 阅读 [backend.md](backend.md)。检查 GitHub App 仓库权限、Zero Trust、`workers.dev` 子域与所需资源权限；优先使用现有 Cloudflare MCP、API 或 Wrangler 授权，缺少交互授权时指出需要用户完成的步骤。
2. 在干净副本安装根目录与 `workers/` 依赖，运行 `npm run backend:init`。`npm run backend:setup -- --dry-run` 只输出离线说明并标明未经核验；`npm run backend:setup -- --check` 只读核对参数、权限、归属、部署状态与首发条件；正式运行会写入远程资源、更新策略，普通重跑不轮换凭证，只有显式 `--rotate` 才轮换。首次安装默认按 backend.md 的手动顺序执行。
3. 后台必须使用连接正确仓库的 **Pages Git 项目**（Build Command `npm run build:snapshot`，Output Directory `dist`）并关闭 Git 自动部署；不要用 Direct Upload 项目代替。Worker 运行时的 `CF_API_TOKEN` 单独配置，仅授予目标账号 Pages 权限；安装向导使用的 `CLOUDFLARE_API_TOKEN` 与运行时 `CF_API_TOKEN` 必须分离。
4. 不把真实 D1 ID、Access AUD、`workers/wrangler*.jsonc` 的个人配置或 `.dev.vars` 提交到仓库。仅本地开发使用 `npm run backend:init -- --with-local` 与 `npm run backend:dev:local`；生产禁止启用 `ALLOW_INSECURE_DEV`。
5. 运行 `npm run backend:doctor`。缺少 `POLICY_AUD` 时后台不可用，创建 Access 应用后补齐并重新部署。首次发布由授权管理员登录管理台确认种子内容并点击「立即发布」；Service Token 不能代替管理员身份。发布或回滚后运行 `npm run backend:verify` 核对实际版本。

## 交付结果

报告目标、实际访问地址、数据来源、已执行的检查、线上版本与未验证项。`built`、`deployed`、`verified` 分开说明；浏览器缺失时把验证标为部分验收（`partial`）。失败时说明停在哪一步、已经写入了什么、下一步如何安全重试；未完成发布时不要把构建通过写成上线成功。
