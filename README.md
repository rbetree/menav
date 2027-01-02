<div align="center">
  <img src="assets/menav.svg" alt="MeNav" width="110">
  <h1>MeNav</h1>
  <p>一个轻量的个人导航网站</p>
  <p>
    <a href="https://rbetree.github.io/menav/"><strong>在线体验</strong></a> ·
    <a href="docs/install.md"><strong>部署指南</strong></a> ·
    <a href="docs/ai-install.md"><strong>让 AI 帮我安装</strong></a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/menav-dark.jpg">
  <img src="docs/images/menav-light.jpg" alt="MeNav 桌面首页和手机搜索结果，展示常用网站与书签分类" width="100%">
</picture>

[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![CI](https://github.com/rbetree/menav/actions/workflows/ci.yml/badge.svg)](https://github.com/rbetree/menav/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/rbetree/menav)](https://github.com/rbetree/menav/stargazers)

你可以把 MeNav 设为浏览器起始页，打开浏览器就能看到邮箱、日历和常用工具的入口。也可以按项目分组，把代码仓库、接口文档和部署控制台放在一起。

- **整理和查找**　手动添加网站或导入浏览器书签，按多级分类整理。记不清网站在哪一组时，直接用中文或拼音搜索。
- **展示内容**　除了链接，还可以放上个人介绍、RSS 订阅的最新文章、GitHub 仓库统计和贡献热力图。
- **自定义外观**　切换明暗主题，调整字体、网站图标和首页欢迎语。

MeNav 默认用 YAML 配置导航，用 Markdown 编写内容。生成的静态网站无需数据库或后端服务。如果你更习惯在网页上编辑和发布，也可以使用 [Cloudflare 管理后台](docs/backend.md)。

## 在本地预览

准备好 Git、Node.js 和 npm。Node.js 最低版本为 [22.23.4](package.json)，推荐使用 24。

本地试用可以直接运行下面的命令。如果打算用 GitHub Pages 发布，建议先点 **Fork** 把项目复制到自己的 GitHub 账号，再把第一行的地址换成你的仓库地址。

```bash
git clone https://github.com/rbetree/menav.git
cd menav
npm run setup -- --target local
```

首次安装依赖需要联网。预览启动后，打开终端显示的地址（默认 <http://localhost:5173>），就能看到示例站点。

## 换成自己的内容

按 `Ctrl+C` 停止预览。第一次建站，建议从只有「常用」和「书签」两页的精简模板开始。

```bash
npm run init-config -- --template minimal
```

如果想在完整示例上修改，请改用 `npm run init-config`。两条命令都不会覆盖已有的 `config/user/`。这个目录一旦存在，MeNav 就用它替代整套示例配置。

1. 打开 `config/user/pages/common.yml`，找到第一个网站，修改 `name`（名称）、`url`（网址）、`description`（描述）和 `icon`（图标）。
2. 打开 `config/user/site.yml`，修改站名和首页欢迎语。

保存后，运行以下命令检查配置并重新启动预览。

```bash
npm run config:doctor
npm run dev:offline
```

在「常用」页点击刚改好的链接，确认能打开目标网站。

`npm run dev:offline` 会跳过 RSS 和 GitHub 数据同步。要查看最新数据，按 `Ctrl+C` 停止预览，再运行 `npm run dev`。它会先同步数据，再启动预览。

如果已有浏览器书签，可以先导出为 HTML 文件，再运行 `npm run import-preview` 在本机预览导入结果。详细步骤见[书签导入指南](docs/bookmarks.md)。

## 发布与维护

**从仓库自动发布**　把自己的仓库连接到 [GitHub Pages](docs/install.md#21-github-pages推荐)、Vercel、Netlify 或 Cloudflare Pages。按[部署指南](docs/install.md)完成设置后，推送配置和内容即可触发构建。

**直接上传静态文件**　在项目目录中运行下面的命令。构建成功后，确认 `dist/index.html` 已生成，再把 `dist/` 里的文件上传到服务器或静态托管平台。这种方式无需 Fork。

```bash
npm run build
```

**在网页上维护**　[Cloudflare 管理后台](docs/backend.md)支持编辑、备份和回滚。内容保存在你自己的 D1 数据库里，不会自动同步到仓库中的 YAML 和 Markdown 文件。管理员发布后，访客才能看到更新后的静态页面。

### 公开前请检查

- **页面可见性**　发布静态站前，请检查 `config/user/` 和 `content/` 中的内容。`hidden: true` 只隐藏导航入口，页面仍可通过链接访问，也会进入站内搜索索引。
- **原始书签**　先在本地筛掉私人链接。原始 HTML 一旦提交，即使后来删除，也可能保留在 Git 历史中。
- **外部请求**　精简模板使用内置图标。完整示例默认会向第三方服务请求网站图标，可能暴露收藏的网址。字体默认随站点加载。详见[外部请求与隐私](docs/configuration.md#外部请求与隐私)。

## 让 AI 帮你安装

把下面这段话发给能读写文件、运行终端命令的 AI 助手。

```text
请按 MeNav 的安装指南帮我搭建导航站。
https://github.com/rbetree/menav/blob/main/docs/ai-install.md

先确认我要本地预览、发布静态站，还是使用 Cloudflare 管理后台。
检查现有环境和配置，说明要改哪些文件，再执行安装和验证。
推送代码、创建云资源或部署前，先征得我的同意。
完成后给我可访问的地址、验证结果和以后修改链接的方法。
```

## 更多文档

- **搭建站点**　[安装与部署](docs/install.md) · [AI 安装指南](docs/ai-install.md) · [管理后台](docs/backend.md)
- **管理内容**　[站点配置](docs/configuration.md) · [书签导入与同步](docs/bookmarks.md)
- **升级与维护**　[更新记录](docs/CHANGELOG.md) · [迁移说明](docs/migrations/2026-12-31.md) · [个人仓库同步演练](docs/sync-rehearsal.md)

<details>
<summary>开发与贡献</summary>

- [开发与架构说明](docs/development.md) 包含项目结构、命令清单和测试方法。
- 提交前运行 `npm run check`，浏览器测试使用 `npm run check:browser`。
- [贡献指南](.github/CONTRIBUTING.md) · [路线图](docs/roadmap.md) · [AGPL-3.0 许可证](LICENSE)

</details>
