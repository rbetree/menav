# MeNav 仓库 AI 指引

MeNav 把浏览器书签变成个人导航站：Astro 生成单页静态站点，数据来自 `config/user/`（不存在时读取 `config/_default/`）与 `content/`；可选 Cloudflare 动态后台位于 `workers/` 与 `admin/`。

## 先读哪份文档

- 要动手安装、预览、发布或配置：读 [docs/ai-install.md](docs/ai-install.md)，按目标进入对应章节。
- 人类操作步骤与平台说明：[docs/install.md](docs/install.md)。
- 配置字段、完全替换策略与字体切换：[docs/configuration.md](docs/configuration.md)。
- 开发命令、架构约束与测试入口：[docs/development.md](docs/development.md)。
- 修改 README 或文档前，先读 [README 与文档写作规范](.github/CONTRIBUTING.md#readme-与文档写作规范)。

## 常用命令

```bash
npm run setup -- --target local  # 新克隆统一入口：按需 npm ci、构建并启动预览（--plan 只读，--build 一次性构建）
npm run verify -- --url <地址> --json # 核对已部署站点的页面、索引、搜索与资源
npm run dev:offline   # 本地预览示例站，默认 http://localhost:5173
npm run config:doctor # 只读配置诊断
npm run build         # 离线构建到 dist/
npm run check         # 提交前检查：lint、单测、构建、审计、类型检查
```

Node.js 要求见 `package.json` 的 `engines`，日常建议 24；干净环境用 `npm ci`。

## 仓库约束

- 用户内容只写在 `config/user/`，不要修改 `config/_default/`；已有 `config/user/` 时构建只读取这一套配置。
- 不提交凭证、真实 D1/Access 标识、`workers/wrangler.jsonc`、`workers/.dev.vars` 或个人书签原文件。
- `git push`、创建或合并 PR、部署、创建云资源、修改仓库远程元数据等对外操作，先向用户说明并获得确认。
- 改动遵循 GitHub Flow 与 Conventional Commits，见 [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md)；完成后至少运行 `npm run check`，涉及 `workers/` 时再运行 `npm --prefix workers run check` 与 `npm run backend:test`。
- 注释只写原因；公开文档不写本机路径、私人仓库或凭证。
