<div align="center">
  <img src="assets/menav.svg" alt="MeNav" width="110">
  <h1>MeNav</h1>
  <p>轻量的个人导航网站生成器 · 纯静态默认部署 · 可选 Cloudflare 在线后台</p>
  <p>
    <a href="https://rbetree.github.io/menav/">在线预览</a> ·
    <a href="docs/install.md">安装与部署</a> ·
    <a href="docs/configuration.md">配置指南</a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/menav-dark.jpg">
  <img src="docs/images/menav-light.jpg" alt="MeNav 桌面首页与手机搜索结果，展示明暗主题、常用网站和书签分类" width="100%">
</picture>

[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/rbetree/menav)](https://github.com/rbetree/menav/stargazers)
[![GitHub forks](https://img.shields.io/github/forks/rbetree/menav)](https://github.com/rbetree/menav/network/members)
[![CI](https://github.com/rbetree/menav/actions/workflows/ci.yml/badge.svg)](https://github.com/rbetree/menav/actions/workflows/ci.yml)

MeNav 基于 Astro、原生 JavaScript 与 YAML 构建，默认生成单页静态导航站，支持从浏览器书签 HTML 批量导入网站链接（可配合 [MarksVault](https://github.com/rbetree/MarksVault) 自动推送），也支持开启基于 Cloudflare 的在线管理后台。

如果觉得项目有用，欢迎 Star/Fork 支持，谢谢！

> 本仓库同时作为**模板与示例站**（示例内容位于 `config/_default/`）。个人使用请 Fork 或新建独立仓库，配置放在 `config/user/`。

## 核心特性

- **两种运行形态**：默认纯静态（YAML 驱动、零后端）；可选 Cloudflare 动态后台（在线编辑、静态快照发布）。
- **模块化配置与多层级分类**：支持 2~4 层嵌套分类、Markdown 内容页、明暗主题、拼音/首字母本地搜索与外部搜索引擎切换。
- **书签批量导入**：支持导入 Chrome/Firefox/Edge/Safari 导出的 HTML 书签，配合 MarksVault 与 GitHub Actions 自动转换并发布。
  MarksVault 链路：浏览器扩展推送书签 HTML 到仓库 `bookmarks/` → GitHub Actions 检测变更并自动导入转换 → 构建部署发布，全程无需手动导出。详见[书签导入指南](docs/bookmarks.md)。
- **时效性数据聚合**：支持定时同步 GitHub 仓库统计、贡献热力图与 RSS 文章列表。

## 选择适合你的形态

| 维度         | 形态一：纯静态站点（默认推荐）                             | 形态二：Cloudflare 动态后端（可选）                                                |
| ------------ | ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **适合人群** | 不想维护后端、习惯用 Git / YAML 或书签导入的个人用户       | 需要网页管理台在线增删改查、接受 Cloudflare 运维成本的用户                         |
| **数据来源** | 仓库内 `config/user/` YAML 与 `content/` Markdown          | Cloudflare D1 数据库（运行时公开站仍为静态快照，不回写仓库）                       |
| **部署方式** | GitHub Pages、Vercel、Netlify、Cloudflare Pages、Docker、自有服务器 | Cloudflare Worker（API + 管理台）+ D1 + Access + Pages Git 项目                    |
| **维护成本** | 极低，Fork 后即可自动构建                                  | 需配置并维护 4 类 Cloudflare 资源与凭证轮换                                        |

> 动态后端需要 Cloudflare 账号。

## 技术栈

- Astro（静态页面构建）+ TypeScript
- HTML5 + CSS3 + 原生 JavaScript（运行时）
- YAML 模块化配置，Zod 做配置校验
- Favicon 第三方服务（可切换 manual 模式）+ Font Awesome 图标
- 形态二：Cloudflare Workers（Hono 路由）+ D1 + Access

运行环境要求：Node.js `22.23.4+`，包管理器使用 npm。

## 项目结构

```text
menav/
├── src/          # Astro 页面/组件、数据准备、书签处理、前端脚本
├── scripts/      # 构建、开发、同步、检查与后端工具脚本
├── config/       # 模块化配置
├── content/      # Markdown 内容页
├── assets/       # 静态资源
├── bookmarks/    # 书签导入入口
├── workers/      # Cloudflare 动态后端（可选）
├── admin/        # 动态后端管理台静态资源
├── test/         # 单元与浏览器契约测试
├── docker/       # Docker 部署文件
├── licenses/     # 第三方组件许可证说明
├── docs/         # 文档中心
├── dist/         # 静态站构建产物
└── dist-node/    # Node 库构建产物
```

## 快速开始

### 方式 A：GitHub Pages 部署（形态一，推荐）

1. **Fork 本仓库**到你的 GitHub 账号。
2. **先启用工作流，再推送**：进入仓库 **Actions** 页面，点击启用 Workflows。Fork 仓库默认不运行 Actions，推送之后再启用不会补触发，必须先启用。
3. 进入 **Settings → Pages**，将 Build and deployment 的 Source 设为 **GitHub Actions**。
4. 在本地克隆仓库，先运行 `npm install`，再运行 `npm run init-config -- --template minimal`（新站推荐，仅含常用与书签）或 `npm run init-config`（完整示例）初始化 `config/user/`；修改后将 `config/user/` 提交并推送到 `main` 分支，等待自动部署。若工作流未启动，在 Actions 页面手动运行 `Build and Deploy Site`。

> GitHub Pages 需要公开仓库。私有仓库请改用 Cloudflare Pages、Vercel 等第三方托管，并设置 `ENABLE_GITHUB_PAGES=false`。

### 方式 B：本地开发与预览

运行环境要求：**Node.js >= 22.23.4**（可使用 `nvm use` 切换）。

依赖安装口径：首次本地开发用 `npm install`；CI/部署等干净环境用 `npm ci`（严格按 lockfile 安装、不改 lockfile）。

```bash
git clone https://github.com/rbetree/menav.git
cd menav
npm install
npm run init-config -- --template minimal  # 新站推荐：仅含常用与书签，内置文楷与本地图标
npm run init-config      # 兼容路径：从 config/_default/ 初始化完整示例
npm run config:doctor    # 只读配置诊断，给出文件、字段与最小修复片段
npm run dev              # 同步缓存、构建并启动本地预览（默认 http://localhost:5173）
```

常用命令：

```bash
npm run dev:offline      # 离线启动本地预览（不刷新 RSS / GitHub 缓存）
npm run dev:astro        # Astro 开发模式（组件热更新）
npm run import-bookmarks # 将 bookmarks/*.html 转换为 config/user/pages/bookmarks.yml
npm run import-preview   # 本地可视化预览书签导入：勾选目录、预览差异、下载 YAML/配置包或应用/撤销
npm run build            # 离线构建静态产物到 dist/
npm run sync             # 刷新 RSS、projects 仓库统计与贡献热力图缓存
npm run check            # 提交前快速检查（等同于 check:fast）
npm run check:fast       # lint + 单元测试 + 构建 + 审计 + 类型检查
npm run check:browser    # 真实浏览器契约测试（需先安装 Playwright Chromium）
```

### 方式 C：让 AI 帮你安装

把下面对应形态的提示词发给 Claude Code、Cursor、Gemini CLI 等支持读写文件和终端的 AI；它会先阅读安装指南，再按步骤协助你安装。预期：形态一约 4 步（Fork、启用 Actions、设 Pages、推送配置），其中启用 Actions 与 Pages 设置可能需要你亲自在网页点确认；形态二还需你参与 Cloudflare 授权与凭证填写，AI 不会索要或保存你的 Token 到聊天记录。

形态一（纯静态，GitHub Pages）：

```text
请先阅读仓库 https://github.com/rbetree/menav 里的 docs/ai-install.md，协助我以形态一（纯静态 + GitHub Pages）安装 MeNav。先启用部署工作流再推送，遇到需要我亲自确认的步骤停下来说明。
```

形态二（Cloudflare 动态后台）：

```text
请先阅读仓库 https://github.com/rbetree/menav 里的 docs/ai-install.md 与 docs/backend.md，协助我以形态二（Cloudflare Worker + D1 + Access）安装 MeNav。凭证只经安全入口填写，不要让我把 Token 发到聊天里。
```

## 文档导航

- **[安装与部署指南](docs/install.md)**：GitHub Pages、Docker、自有服务器、第三方 CI/CD 与 Cloudflare 动态后端完整安装步骤
- **[AI 安装指南](docs/ai-install.md)**：给 Claude Code / Cursor / Gemini CLI 的安装规范、工具准备与安全边界
- **[配置指南](docs/configuration.md)**：`site.yml`、`pages/*.yml`、完全替换策略、多层级分类与 Markdown 内容页
- **[书签导入指南](docs/bookmarks.md)**：浏览器书签 HTML 导出、本地可视化预览与导出、导入命令、确定性输出与 MarksVault 扩展集成
- **[动态后端运维手册](docs/backend.md)**：Worker + D1 + Access + Pages 的数据契约、版本发布、回滚与故障排查
- **[开发与架构说明](docs/development.md)**：Astro 单页架构、构建流程、运行时契约、CSS 模块化与测试命令
- **[个人仓库同步演练](docs/sync-rehearsal.md)**：保护范围、升级演练、冲突停止、验证与回退流程
- **[路线图](docs/roadmap.md)** 与 **[更新记录](CHANGELOG.md)**
- **[历史迁移说明](docs/migrations/2025-12-27.md)**、**[2026-01-02 迁移说明](docs/migrations/2026-01-02.md)**：破坏性变更与配置迁移要点

## 隐私说明

- **站点图标（favicon）**：是否请求第三方图标服务取决于 `icons.mode` 与站点级配置。`favicon` 模式会向第三方 favicon 服务请求图标，请求中包含你收藏站点的 URL，服务商可能据此得知你收藏了哪些站点；`faviconUrl` 指向远程图片时会直接请求该地址，指向本地 `assets/` 图片则不发起该请求。将图标模式改为 `manual` 会使用手动指定的 Font Awesome 图标、不再请求 favicon 服务，但页面仍可能因下方字体或样式资源而访问第三方。
- **字体**：新站默认使用随仓库构建的霞鹜文楷（`fonts.cssUrl: ./assets/fonts/wenkai/style.css`），字体资源从站点自身加载，不请求外部字体域；`fonts.source` 为 `system` 时只使用系统字体；为 `css` 时请求 `fonts.cssUrl` 指向的地址；为 `google` 时请求 Google Fonts。是否发起字体请求以实际使用的 `site.yml` 配置为准。
- **样式与图标资源**：以构建产物 `dist/` 中的实际引用为准；使用第三方 CDN 的版本或配置会由浏览器请求对应 CDN，本地托管时不产生该请求。
- **RSS / GitHub 同步**：启用文章 RSS、GitHub 仓库统计与贡献热力图同步时，`npm run sync`、`npm run dev` 与 GitHub Pages 部署工作流会访问对应 RSS 源与 GitHub，请求来自你的构建环境（本机或 CI），不经过 MeNav 作者的服务器；`npm run build` 与 `npm run dev:offline` 默认离线，不刷新这些数据。
- **形态二数据**：动态后台的导航数据保存在你自己的 Cloudflare D1 中，公开站为静态快照；管理台受 Cloudflare Access 保护。

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=rbetree/menav&type=Date)](https://www.star-history.com/#rbetree/menav&Date)
