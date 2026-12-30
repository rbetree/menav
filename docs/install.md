# 安装与部署指南

先看效果：[公开示例](https://rbetree.github.io/menav/) 的本地搜索里输入 `zhihu` 可以找到「知乎」。推荐先在本地预览，再选择托管平台发布。

- **形态一（纯静态站点，默认推荐）**：数据来自 `config/user/`（不存在时读取 `config/_default/`）的 YAML 与 `content/` 的 Markdown，构建输出静态 `dist/`。
- **形态二（Cloudflare 动态后端，可选）**：Worker + D1 + Access 与 `admin/` 管理台，公开站仍由 Pages 通过 D1 快照构建。安装、账号权限、首发、版本核对、轮换与回滚见 [动态后端手册](backend.md)，与静态发布互不依赖。

> 概念区分：`docker/Dockerfile.dynamic` 是**形态一**的容器变体（容器启动时执行静态构建），与 Cloudflare 动态后端无关。

使用 AI 安装时先读 [AI 安装指南](ai-install.md)。本文命令逐行复制即可，Windows PowerShell 与 bash 均适用；需要设置环境变量的地方分别给出两种写法。

## 一、先本地预览

**前置**：Node.js `>= 22.23.4`（日常建议 24，版本要求以 `package.json` 的 `engines` 为准）、npm、git。Windows 与 WSL/Linux 不要共用 `node_modules`。

**最短操作**（在空目录执行；已有仓库跳过前两行）：

```bash
git clone https://github.com/rbetree/menav.git
cd menav
npm run setup -- --target local
```

`npm run setup -- --target local` 是新克隆的统一入口：缺少 `node_modules` 时先按 lockfile 执行 `npm ci`，已有可用依赖时跳过安装，然后构建并启动本地预览（默认 `http://localhost:5173`）。已有 `config/user/` 不会被覆盖；`node_modules` 存在但不完整时脚本会停止并提示手动运行 `npm ci`，不会自动清空重装。

**只读预检与机器输出**：

```bash
npm run --silent setup -- --target local --plan --json
npm run --silent setup -- --target local --build --json
```

- `--plan` 只读：不安装、不创建、不写配置，输出可继续与缺少的条件、预期变更和下一步。
- `--build` 一次性构建校验，完成后退出，适合 CI 使用；`--json` 时 stdout 只有一个 JSON 对象，子进程日志与诊断走已脱敏的 stderr。经 npm 调用时加 `--silent`，避免 npm 在 stdout 打印脚本横幅。
- 停止预览：按 `Ctrl+C`，或关闭标准输入。
- 退出码：0 表示该模式完成，2 参数或配置错误，3 等待身份或授权，4 目标冲突，5 执行失败，6 验证失败，7 超时或中断待核实。

**成功标志**：终端输出 `就绪` 与 `http://localhost:5173`；打开后首页和 `/?page=bookmarks` 可切换，本地搜索输入 `zhihu` 出现「知乎」。

**说明**：

- `npm ci` 按 lockfile 安装依赖，首次需要网络；已有依赖时先确认可用，不要盲目重装。`npm run setup -- --target local` 等价于按需 `npm ci` 后再执行 `npm run dev:offline`。
- `dev:offline` 只跳过 RSS 与 GitHub 的外部同步，不表示完全离线；需要刷新这些数据时运行 `npm run sync`。
- 只预览示例无需初始化配置。需要修改内容时按 [配置指南](configuration.md#修改第一条链接) 运行 `npm run init-config`，编辑 `config/user/pages/common.yml` 的第一条网站，再 `npm run build` 并检查 `dist/`。
- 可选导入书签：将浏览器导出的**一份** HTML 放入 `bookmarks/` 后运行 `npm run import-bookmarks`；也可以先运行 `npm run import-preview` 在本机浏览器预览、勾选目录、查看差异并下载 YAML/配置包或应用与撤销，详见[书签导入指南](bookmarks.md)。

**失败恢复**：

- `Node.js 版本不受支持`：切换到 Node 24（`nvm use 24`；nvm-windows 不识别 `.nvmrc` 时直接 `nvm use 24`）。
- 端口被占用：bash 用 `PORT=5174 npm run dev:offline`；PowerShell 先执行 `$env:PORT="5174"` 再执行 `npm run dev:offline`（`MENAV_PORT` 同样可用）。
- 配置报错：运行 `npm run config:doctor` 查看文件、字段与最小修复片段；不要删除已有的 `config/user/`。
- `npm ci` 失败：检查网络与 Node 版本后重试；不要在同一目录混用不同平台的 `node_modules`。

**停止与撤销**：按 `Ctrl+C` 停止。预览只写入 `dist/`、`public/` 生成资源与 `dev/` 缓存（均被 Git 忽略），不会改动 `config/user/`。

## 二、静态发布（形态一）

### 2.1 GitHub Pages（推荐）

**前置**：GitHub 账号；仓库能启用 Pages 与 Actions（GitHub Free 的 Pages 对仓库可见性有要求，私有仓库公开站点的限制见[官方说明](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages)）；仓库变量 `ENABLE_GITHUB_PAGES` 不为 `false`。

**只读计划**（不写入任何远程资源）：

```bash
npm run --silent setup -- --target github-pages --plan --json
```

计划经 `gh` 只读 API 检查登录账号、目标仓库与写权限、是否为 MeNav 仓库、目标分支及当前提交、工作流状态、`ENABLE_GITHUB_PAGES` 与 Pages 来源，列出资源标识、可见性、预期变更、费用风险与需授权项。`--repo owner/name` 指定仓库（默认读取 `origin` 远端），`--branch` 指定目标分支（默认 `main`）。计划只表示计划可读，不代表已经部署。

**自动执行**（需要仓库 admin 权限与已登录的 `gh`，会写入远程资源并触发 Actions）：

```bash
npm run --silent setup -- --target github-pages --apply --json
```

- `--apply` 会先做与计划相同的探测，再按服务端现状跳过已完成项：创建 Pages 站点或把来源切换为 GitHub Actions、启用 `Build and Deploy Site` 工作流；`ENABLE_GITHUB_PAGES=false` 时默认返回冲突，只有显式加 `--enable-pages` 才把它设为 `true`。
- 触发前读取目标分支当前提交并与本地分支核对；在目标分支手动触发工作流（带 `tracking_id` 输入），按运行名称与 run ID 关联本次运行，不取列表第一条。旧版工作流没有追踪输入时，按触发前后的运行列表关联；无法唯一关联会返回冲突。
- 等待运行完成并核对分支与提交：`--poll-interval` 控制初始轮询间隔（默认 2000ms，失败退避到最多 10000ms），`--wait-timeout` 控制总等待上限（默认 900000ms）。超时返回退出码 7，按相同参数重跑会续等同一运行，不会重复触发；运行被取消返回失败（退出码 5），不会报上线。
- 运行成功后确认 `build` 与 `deploy` 作业均成功；缺少 `deploy` 作业（例如 `ENABLE_GITHUB_PAGES=false` 跳过部署或非 `main` 分支）按失败处理，不报成上线。部署地址优先取本次 `deploy` 作业输出，缺失时回退 Pages API 的 `html_url`。
- 站点核验复用 `verify`：检查首页、运行时配置、页面直达、搜索索引与内容版本、搜索词、子路径资源、主题字体、公开版本清单 `menav-build.json`（`buildId`、`version`、`commit`、`indexVersion`，不含账号、路径或私有内容）与来源提交。工作流在 `main` 上由书签导入追加的新提交，按 compare API 确认只由 `github-actions[bot]` 追加；否则按过期产物判为验证失败（退出码 6），遇到旧缓存会限时复核。
- 本地无需 `npm ci`；浏览器验收需要本机 Playwright，缺失时结果为 `partial`（部分验收，退出码 0）。`--page` 与 `--query` 可指定核验的页面 ID 与搜索词（默认 `bookmarks` 与 `zhihu`，自定义站按实际内容调整）。`--json` 时 stdout 只有一个 JSON 对象，日志与诊断走已脱敏的 stderr。
- 退出码：0 完成（含 `partial`），2 参数或配置错误，3 未登录或权限不足，4 目标冲突、错误分支或禁用部署，5 执行失败，6 验证失败（含过期产物），7 超时或中断待核实。失败或超时后用相同参数重跑即可恢复：已有 Pages/工作流配置会跳过，同一操作标识的运行会沿用，不重复创建或触发。

**手动操作**（未授权自动执行或平台界面受限时）：

1. Fork 本仓库到你的账号。
2. 在 Fork 仓库的 **Actions** 页面启用 Workflows。Fork 默认不运行 Actions，推送后再启用不会补触发。
3. 进入 **Settings → Pages**，把 Build and deployment 的 Source 设为 **GitHub Actions**。
4. 只部署示例站时：打开 **Actions → Build and Deploy Site → Run workflow**，选择 `main` 运行。
5. 部署个人配置时：克隆自己的 Fork，运行 `npm run init-config`（或 `--template minimal`），提交 `config/user/` 到 `main` 并推送；工作流会自动处理 `bookmarks/*.html`、运行 `npm run sync` 与 `npm run build`。推送后若未触发，再执行第 4 步。

**成功标志**：Actions 中 `deploy` 作业成功；`gh api repos/{owner}/{repo}/pages --jq .html_url` 返回站点地址；打开地址后首页、`/?page=bookmarks` 与搜索正常；`npm run --silent verify -- --url <站点地址> --json` 通过（含 `menav-build.json` 与来源提交核对）。默认每天 UTC 02:00 定时刷新（可在 `.github/workflows/deploy.yml` 调整）。

**失败恢复**：

- 工作流未触发：执行 `gh workflow run "Build and Deploy Site"`，或在 Actions 页面手动运行。
- 构建失败：查看 `build` 作业日志中的配置校验、书签导入或构建错误，修复后重新运行。
- `ENABLE_GITHUB_PAGES=false`：确认需要 GitHub Pages 后加 `--enable-pages` 重跑，或在 **Settings → Secrets and variables → Actions → Variables** 设为 `true`；只用第三方托管时保持 `false`，跳过部署不代表已上线。
- 仓库为私有或不需要 GitHub Pages：设置 `ENABLE_GITHUB_PAGES=false`（对后续运行生效），改用其他托管，并保留工作流的书签自动处理。
- 本地提交与远端分支不一致：先推送本地提交或切到与远端一致的提交后重试；本地未提交改动不会包含在远端部署中。
- 验证失败或过期产物：稍后重跑 `npm run --silent verify -- --url <站点地址> --json` 复核；确认线上产物提交后再重试部署。
- 同步上游 Fork 后未触发部署：重复手动操作第 4 步。

**撤销**：在 **Settings → Pages** 取消发布，或设置 `ENABLE_GITHUB_PAGES=false` 停止后续部署；删除 Fork 仓库会同时移除站点。

### 2.2 Vercel / Netlify / Cloudflare Pages（连接 Git）

**前置**：对应平台账号并授权访问目标仓库。仓库已提供 `vercel.json` 与 `netlify.toml`，控制台字段与版本限制以各平台当时的官方文档为准（未在本仓库逐项实测）。

**最短操作**：在平台导入仓库，确认以下配置后部署：

- Install Command：`npm ci`
- Build Command：`npm run build`（需要刷新时效数据时先执行 `npm run sync`，再执行 `npm run build`）
- Output Directory：`dist`
- Node 版本：`24`（最低 `>= 22.23.4`）
- 不使用 GitHub Pages 时，在仓库 Actions 变量设置 `ENABLE_GITHUB_PAGES=false`。

**成功标志**：平台构建日志成功，打开分配的域名能看到首页，`/?page=bookmarks` 与搜索正常。

**失败恢复**：Node 版本不符时在平台设置 Node 版本；构建失败先本地执行 `npm run build` 复现并运行 `npm run config:doctor`；配置修改后在平台重新部署。**撤销**：在平台删除项目或断开仓库。

### 2.3 Cloudflare Pages 直传

**前置**：Cloudflare 账号；`npm --prefix workers ci` 安装 wrangler；已 `npx wrangler login` 或设置 `CLOUDFLARE_API_TOKEN`；工作区干净。

**最短操作**：

```bash
npm ci
npm --prefix workers ci
cd workers
npx wrangler login
cd ..
npm run build
npm run pages:create -- YOUR_PROJECT_NAME
npm run pages:deploy -- YOUR_PROJECT_NAME
```

**成功标志**：两个脚本输出项目名与部署地址，打开地址能看到站点与搜索。`npm run pages:create` 创建前后都会检查 Git 状态。

**失败恢复**：

- 工作区不干净：先提交 `config/user/` 等改动，再重跑。
- 当前 wrangler（4.156 起实测）在没有 `--force` 时会把项目委托给 Cloudflare Workers，自动修改跟踪文件并生成根目录 `wrangler.jsonc` 与 `public/`；脚本会还原跟踪文件、删除生成的未跟踪文件后报错退出，按报错检查工作区后重试。
- `.wrangler/` 残留（例如 `.wrangler/deploy/config.json` 指向不存在的 `dist/client/wrangler.json`）会导致部署失败，删除 `.wrangler/` 后重试。
- 项目已存在：先核实类型，不要重复创建。

**撤销**：在 Cloudflare Dashboard 删除该 Pages 项目；绑定自定义域时删除对应 CNAME 记录。

### 2.4 Docker

**前置**：Docker 与 Docker Compose。默认镜像在构建阶段生成 `dist/`，运行阶段以非 root 的 `nginx` 用户监听容器内 `8080` 端口。

**最短操作**：

- 预构建镜像（包含默认示例站）：

  ```bash
  docker compose pull
  docker compose up -d --no-build
  ```

- 本地构建镜像（使用当前 `config/` 与 `bookmarks/`）：

  ```bash
  docker compose up -d --build
  ```

- 挂载配置、重启即重建（`docker/Dockerfile.dynamic`）：

  ```bash
  docker build -f docker/Dockerfile.dynamic -t menav:dynamic .
  docker run --rm -p 80:8080 -v "$PWD/config:/app/config" -v "$PWD/bookmarks:/app/bookmarks" -e MENAV_ENABLE_SYNC=false -e MENAV_IMPORT_BOOKMARKS=false menav:dynamic
  ```

**可选参数**：`MENAV_PORT`（宿主机端口，默认 `80`，容器内固定 `8080`）、`MENAV_ENABLE_SYNC`（构建时是否运行 `npm run sync`，默认 `false`）、`MENAV_IMPORT_BOOKMARKS`（构建前是否导入书签，默认 `false`）。PowerShell 先逐项设置 `$env:MENAV_PORT="8000"` 等，再执行 `docker compose up -d --build`；bash 可用 `MENAV_PORT=8000 docker compose up -d --build`。

**成功标志**：`docker compose ps` 显示服务运行，打开 `http://localhost`（或 `MENAV_PORT`）看到站点。

**失败恢复**：端口被占用时改 `MENAV_PORT`；构建失败看构建日志，书签导入失败会保留输入与旧配置且不产出残缺站点；`MENAV_IMPORT_BOOKMARKS=true` 时 `bookmarks/` 顶层只能有一份普通 HTML，且挂载目录需对 UID 1000 可写。注意构建镜像会把 `bookmarks/` 复制进构建层，敏感书签请先本地筛选。

**撤销**：`docker compose down`；删除本地镜像 `menav:dynamic`。

### 2.5 自有服务器

**前置**：能运行 `npm run build` 的环境与一台静态 Web 服务器。

**最短操作**：在仓库根目录执行 `npm run build`（需要刷新缓存时先执行 `npm run sync`，再执行 `npm run build`），把 `dist/` 部署到 Web 服务器。Nginx 参考配置：

```nginx
server {
    listen 80;
    server_name your-domain.com;
    root /path/to/dist;
    index index.html;

    error_page 404 /404.html;
    location = /404.html {
        internal;
        add_header Cache-Control "no-store" always;
    }
    location / {
        try_files $uri $uri/ =404;
        add_header Cache-Control "no-store" always;
    }
}
```

**成功标志**：访问域名能看到首页，`/?page=bookmarks` 与搜索正常，`/404.html` 生效。

**失败恢复**：子路径部署时确认 `site.yml` 的 `url` 以 `/` 结尾且资源路径正确；页面 404 时检查是否完整上传 `dist/`；回退时恢复上一版 `dist/` 目录。

**撤销**：停止站点或移除部署目录；保留旧版 `dist/` 即可回退。

### 2.6 发布后验证清单

```bash
npm run check
npm run --silent verify -- --url https://example.org/menav/ --json
```

- 确认 `dist/index.html`、`dist/404.html`、`dist/search-index.json`、`dist/menav-build.json` 已生成。
- 打开线上地址，检查首页、`/?page=bookmarks` 与本地搜索（默认示例输入 `zhihu`）。
- 修改过仓库代码或配置时，提交前运行 `npm run check`。
- `verify` 检查主页、运行时配置与预期版本、页面直达（单页回退返回 200 时仍核对页面结构）、搜索索引状态与内容版本、公开版本清单 `menav-build.json`、搜索词命中、子路径资源与主题字体；默认尝试用 Playwright 浏览器打开页面、直达页面并试搜，缺少浏览器时结果标为 `partial`（部分验收）并返回退出码 0。`--no-browser` 跳过浏览器验收，`--require-browser` 要求完整验收；`--page`、`--query`、`--expect-version`、`--expect-index-version`、`--expect-commit` 可按自定义站调整。动态后台快照的 `menav-build.json` 只含 `publicationId` 与 `revision`，由 `npm run backend:verify` 核对。退出码 0 完成（含部分验收），2 参数错误，6 验证失败，7 超时待核实。

## 三、动态后台（形态二）

Cloudflare 动态后台有独立的安装顺序与资源边界，见 [动态后端手册](backend.md)。静态站与动态后台互不依赖，不需要后台时无需准备任何 Cloudflare 资源。

## 四、平台与验证范围

验证级别按实际记录：指南可用（文档步骤可照做）、入口可用（命令或配置文件存在并可调用）、自动执行（脚本自动完成主要步骤，但未在真实平台端到端跑通）、端到端已验证（在真实隔离目标上完成发布与核验）。记录日期 2026-12-31，项目版本 2.0.0。

| 平台                  | 指南可用 | 入口可用                                               | 自动执行                                                         | 端到端已验证                                                 | 环境与备注                                             | 撤销动作                                                         |
| --------------------- | -------- | ------------------------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------- |
| 本地预览              | 是       | `npm run setup -- --target local`、`npm run verify`    | 是（按需安装、构建、预览、只读计划）                             | 是（干净副本已记录）                                         | Node.js 24；本地状态在 `dev/setup/local.json`          | 停止进程；预览只写入被忽略的产物目录                             |
| GitHub Pages          | 是       | `.github/workflows/deploy.yml`、`setup --plan/--apply` | 是（模拟 GitHub 服务覆盖首发、重试、错误分支、禁用、取消、超时） | 否（需 Owner 授权的隔离仓库执行真实 Fork、Actions 与 Pages） | Node.js 24；模拟 `gh` 与站点；真实远程写入未在本机执行 | Settings → Pages 取消发布；`ENABLE_GITHUB_PAGES=false`；删除仓库 |
| Vercel                | 是       | `vercel.json`、`npm run build`；模板按钮未实测         | 否                                                               | 否                                                           | 文档与配置核对；平台控制台未逐项实测                   | 平台删除项目或断开仓库                                           |
| Netlify               | 是       | `netlify.toml`、`npm run build`                        | 否                                                               | 否                                                           | 文档与配置核对；平台控制台未逐项实测                   | 平台删除项目或断开仓库                                           |
| Cloudflare Pages 直传 | 是       | `pages:create`、`pages:deploy`                         | 否（脚本与工作区保护有单测，真实账号未验证）                     | 否                                                           | Node.js 24；需按目标账号验证                           | 删除 Pages 项目；删除自定义域 CNAME                              |
| Docker                | 是       | `Dockerfile`、`docker-compose.yml`、`docker/`          | 否                                                               | 否                                                           | 需在目标容器环境核对 8080、健康检查、非 root 与持久化  | `docker compose down`；删除本地镜像                              |
| 自有服务器            | 是       | `npm run build` 输出 `dist/`                           | 否                                                               | 否                                                           | 子路径与旧产物切换需在目标主机验证                     | 停止站点或移除部署目录；恢复上一版 `dist/`                       |
| Cloudflare 动态后台   | 是       | `backend:*` 脚本与 `docs/backend.md`                   | 否（待 T08 完成后接入统一入口）                                  | 否                                                           | 见 [动态后端手册](backend.md)，按目标账号隔离验证      | 见动态后端手册的回滚与清理章节                                   |
