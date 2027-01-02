<div align="center">
  <img src="assets/menav.svg" alt="MeNav" width="110">
  <h1>MeNav</h1>
  <p>把浏览器书签变成自己的导航站，输入拼音就能找到收藏。</p>
  <p>
    <a href="https://rbetree.github.io/menav/"><strong>在线试用</strong></a> ·
    <a href="docs/install.md"><strong>部署我的站点</strong></a> ·
    <a href="docs/ai-install.md"><strong>交给 AI</strong></a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/menav-dark.jpg">
  <img src="docs/images/menav-light.jpg" alt="MeNav 桌面首页与手机搜索结果，展示明暗主题、常用网站和书签分类" width="100%">
</picture>

导入浏览器书签 · 中文和拼音搜索 · 纯静态托管 · 可选在线管理

[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![CI](https://github.com/rbetree/menav/actions/workflows/ci.yml/badge.svg)](https://github.com/rbetree/menav/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/rbetree/menav)](https://github.com/rbetree/menav/stargazers)

## 先在本地试用

需要 Node.js >= 22.23.4（日常建议 24，版本要求以 [package.json](package.json) 为准）和 npm。在空目录执行：

```bash
git clone https://github.com/rbetree/menav.git
cd menav
npm ci
npm run dev:offline
```

打开终端给出的地址（默认 `http://localhost:5173`）即可预览。首次安装依赖需要网络；`dev:offline` 只是跳过 RSS 与 GitHub 的外部同步，需要刷新这些数据时运行 `npm run sync`。

上面的克隆地址指向上游仓库，只用于本地试用；部署自己的站点前请先 Fork 并克隆自己的仓库，见[安装与部署指南](docs/install.md#21-github-pages推荐)。

## 换成你的收藏

1. 按 `Ctrl+C` 停止预览，运行 `npm run init-config -- --template minimal`（新站推荐，仅常用与书签）或 `npm run init-config`（完整示例）初始化 `config/user/`。已有 `config/user/` 会保留，不会覆盖。
2. 编辑 `config/user/pages/common.yml` 的第一条网站，替换 `name`、`url`、`description` 与 `icon`；站名和作者在 `config/user/site.yml` 修改。
3. 运行 `npm run config:doctor` 检查配置，再运行 `npm run build` 构建，确认生成了 `dist/index.html`、`dist/404.html` 与 `dist/search-index.json`；重启 `npm run dev:offline` 预览修改结果。
4. 按 [安装与部署指南](docs/install.md) 选择托管平台并发布 `dist/`。

```bash
npm run init-config -- --template minimal
npm run config:doctor
npm run build
```

## 交给 AI

把下面这段话发给能读写文件并执行终端命令的 AI：

```text
请阅读 https://github.com/rbetree/menav/blob/main/docs/ai-install.md ，先判断我是想本地预览、静态发布还是使用 Cloudflare 后台，再检查现有环境并列出将要写入的位置和预期线上地址。未经我确认不要 push、创建资源或部署，完成后告诉我实际地址和校验结果。
```

## 公开之前

- 公开站会包含 `config/user/` 与 `content/` 的全部内容；`hidden` 只隐藏导航，不限制访问与搜索。
- 原始书签 HTML 即使删除也可能留在 Git 历史；推送前先在本地筛选，见 [书签导入指南](docs/bookmarks.md)。
- 默认图标模式会请求第三方 favicon 服务，可能暴露收藏域名；字体默认随站点自带。外部请求与隐私细节见 [配置指南](docs/configuration.md#外部请求与隐私)。

## 文档导航

- [安装与部署指南](docs/install.md)：先预览再部署，覆盖 GitHub Pages、Vercel、Netlify、Cloudflare Pages、Docker 与自有服务器。
- [AI 安装指南](docs/ai-install.md)：AI 如何识别环境、执行命令、验证链接与恢复失败。
- [配置指南](docs/configuration.md)：修改第一条链接、完全替换策略、导航 ID、旧站升级与字体切换。
- [书签导入指南](docs/bookmarks.md)：本地试导、本地可视化预览与导出、可见性风险、备份、MarksVault、错误输入与导入结果。
- [动态后端手册](docs/backend.md)：Cloudflare 后台的安装、账号权限、首发、版本核对、轮换与回滚。
- [开发与架构说明](docs/development.md)：架构、完整命令清单、测试、CSS 模块与海报复拍。
- [个人仓库同步演练](docs/sync-rehearsal.md)：保护范围、升级演练、冲突停止、验证与回退流程。
- [路线图](docs/roadmap.md)、[更新记录](docs/CHANGELOG.md) 与[迁移说明](docs/migrations/2026-12-31.md)。

<details>
<summary>开发、检查与贡献</summary>

- 完整开发命令见 [开发与架构说明](docs/development.md)，提交前运行 `npm run check`，浏览器契约测试运行 `npm run check:browser`。
- 分支、提交与 PR 约定见 [贡献指南](.github/CONTRIBUTING.md)，后续方向见 [路线图](docs/roadmap.md)。
- 项目使用 [AGPL-3.0](LICENSE) 许可。

</details>
