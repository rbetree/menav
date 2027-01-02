# 配置指南

本指南回答如何修改第一条链接、替换整套配置、维护导航 ID、从旧站升级，以及在霞鹜文楷与系统字体之间切换。字段类型与可选值以 [schema](../src/lib/config/schema/site.ts) 和默认配置 [config/\_default/site.yml](../config/_default/site.yml) 为准。

## 修改第一条链接

1. 如果还没有 `config/user/`，先初始化：

   ```bash
   npm run init-config -- --template minimal
   ```

   - `--template minimal`（新站推荐）：只生成 `site.yml`、`pages/common.yml`、`pages/bookmarks.yml`，导航仅含「常用」与「书签」，内置文楷、本地图标，不含作者个人信息、社交链接与 RSS/GitHub 外部聚合。
   - 无参数 `npm run init-config`：从 `config/_default/` 复制完整示例配置。
   - 已有 `config/user/` 时两种方式都只跳过，不覆盖、不补齐缺失文件。

2. 打开 `config/user/pages/common.yml`，修改 `categories` 中第一条 `sites` 的 `name`、`url`、`description`、`icon`。站名、作者与首页欢迎语在 `config/user/site.yml` 的 `title`、`author`、`profile` 修改。

3. 运行只读诊断、构建并预览：

   ```bash
   npm run config:doctor
   npm run build
   npm run dev
   npm run check
   ```

   `config:doctor` 不写文件，有错误时退出码为 1；`build` 成功后检查 `dist/index.html`、`dist/404.html`、`dist/search-index.json`；`dev` 会先刷新联网缓存再启动本地预览，只想离线预览时改用 `npm run dev:offline`。

4. 撤销：删除 `config/user/` 会回到 `config/_default/` 示例配置；如果 `config/user/` 已纳入 Git，用 `git checkout -- config/user/` 恢复。

## 配置加载机制（完全替换）

MeNav 只加载**唯一**一套配置目录，不做合并：

1. 存在 `config/user/` 时，只加载 `config/user/`，完全忽略 `config/_default/`。
2. 否则加载 `config/_default/` 作为默认示例。

因此 `config/user/` 一旦存在，就必须包含完整的一套配置（`site.yml` 与 `navigation` 引用的 `pages/<id>.yml`），缺失文件不会从默认配置补齐。不要直接修改 `config/_default/`。

`config/templates/minimal/` 只作为 `npm run init-config -- --template minimal` 的复制来源，不参与运行时加载。

```text
config/
├── _default/           # 默认示例（完整示例站）
│   ├── site.yml
│   └── pages/{common,projects,articles,content,bookmarks}.yml
├── templates/minimal/  # 最小个人模板
│   ├── site.yml
│   └── pages/{common,bookmarks}.yml
└── user/               # 你的配置（存在即完全替换 _default）
    ├── site.yml
    └── pages/<id>.yml
```

## 配置诊断（只读）

```bash
npm run config:doctor                         # 检查当前生效的配置目录
npm run config:doctor -- --dir config/user    # 指定配置目录
npm run config:doctor -- --dir config/templates/minimal
```

`config:doctor` 不写入任何文件；有错误时退出码为 1，仅提示时退出码为 0。每条诊断包含文件、字段、关联的 `navigation.id`（能确定时）、原因和可直接粘贴的最小修复片段。

| 场景                                                              | 诊断内容                                                    | 级别      |
| ----------------------------------------------------------------- | ----------------------------------------------------------- | --------- |
| 配置目录缺失                                                      | 给出 `npm run init-config -- --template minimal`            | 错误      |
| 缺少 `site.yml`                                                   | 文件、字段、原因与最小 `site.yml` 片段                      | 错误      |
| 缺少 `pages/` 目录                                                | 列出应创建的 `pages/<id>.yml` 片段                          | 错误      |
| `navigation[].id` 缺少对应页面文件                                | 关联 `navigation.id`、字段位置与 `pages/<id>.yml` 片段      | 提示      |
| 隐藏页（`hidden: true`）缺少页面文件                              | 关联 `navigation.id` 与页面片段                             | 提示      |
| 重复 `navigation[].id`                                            | 重复项字段位置与唯一 id 片段                                | 错误      |
| 导航 id 与页面文件名疑似错别字                                    | 合并修复提示（改 id 或补页面文件）                          | 提示      |
| 孤儿页（页面文件未在 navigation 声明）                            | 文件、关联 `navigation.id`，提示 `hidden: true` 或删除文件  | 错误      |
| schema 字段错误 / 未知字段                                        | 具体文件与字段路径、类型修复片段                            | 错误      |
| 旧版单文件配置（`config.yml` / `config.yaml` / `navigation.yml`） | 迁移提示与最小片段，见 [迁移示例](migrations/2026-12-31.md) | 错误/提示 |

当前版本不提供自动修复；任何自动修复都应先展示差异并备份原配置。

## 导航与页面

- 导航只写在 `site.yml` 的 `navigation` 数组；**第一项就是首页**，旧字段 `active` 不再生效。
- 每项支持 `id`、`name`、`icon`，以及可选 `hidden`、`submenu`。
- `id` 必填、唯一，匹配 `^[a-z][a-z0-9-]*$`，并与 `pages/<id>.yml` 对应。`pages/*.yml` 必须由 `navigation[]` 声明；未声明的页面文件会让构建报错。
- `hidden: true` 只是不显示在侧边栏，页面仍可通过 `/?page=<id>` 访问，也会进入搜索索引，不是访问控制。
- 导航中声明了 `id` 但缺少 `pages/<id>.yml` 时构建仍会生成该页面（标题回退为导航名称、分类为空、模板回退为通用 `page`），诊断会给提示。
- `submenu` 显式配置时始终使用配置值；未配置时按该页顶层分类自动生成（沿用分类的 `name`、`icon` 与 `slug`）。
- 可选 `slug` 优先保留；未提供时按 `name` 自动生成，同一页面内同名分类依次追加 `-2`、`-3`。

### 页面字段

`pages/<id>.yml` 常用字段：`title`、`subtitle`、`template`、`categories`、`content`。`template` 可选 `page | projects | articles | bookmarks | content | search-results`；缺省时优先使用与页面 ID 同名的内置类型，否则回退 `page`。

站点列表必须写在 `categories[].sites` 或更深层级中，页面顶层 `sites` 不再支持。每个 `sites[]` 支持 `name`、`url`、`icon`、`description`、`faviconUrl`、`forceIconMode`、`external`、`style`、`type`；描述建议不超过 30 个字符。

### 多层级嵌套（2-4 层）

层级命名自顶向下为 `categories` → `subcategories` → `groups` → `subgroups` → `sites`，每层均支持 `name`、`icon`、`slug`、`sites`，可混用不同层级。完整示例见 [config/\_default/pages/bookmarks.yml](../config/_default/pages/bookmarks.yml)。

```yaml
categories:
  - name: 示例分类
    subcategories:
      - name: 示例子分类
        groups:
          - name: 示例分组
            subgroups:
              - name: 示例子分组
                sites:
                  - name: 示例站点
                    url: https://example.com
```

### 内容页（template: content）

`content.file` 指向本地 Markdown 文件（推荐放在 `content/` 下），构建期渲染为 HTML：禁止 raw HTML 与图片，链接按 `security.allowedSchemes` 白名单处理。

```yaml
# config/user/pages/about.yml
title: 关于
subtitle: 项目说明
template: content

content:
  file: content/about.md
```

## 字体：文楷与系统栈切换

新站默认使用随仓库提供的内置霞鹜文楷（`lxgw-wenkai-webfont@1.7.0`，OFL-1.1），字体从站点自身加载，不请求外部字体域：

```yaml
fonts:
  source: css
  cssUrl: ./assets/fonts/wenkai/style.css
  family: LXGW WenKai, system-ui, sans-serif
  weight: normal
  preload: false
```

- `fonts.source: css | google | system`。未配置或为空对象时默认 `system`，用于兼容旧配置与旧快照，不会自动切换成文楷。
- 构建时仅在 `source: css` 且 `cssUrl` 为内置相对地址 `./assets/fonts/wenkai/style.css` 时，从依赖复制 400/700 字重分片并合并 CSS 到 `assets/fonts/wenkai/`，同时复制 `OFL.txt` 与 `LICENSE`。浏览器按 `unicode-range` 只请求当前页面用到的分片。
- 已显式选择 `system`、自定义 `cssUrl` 或 `google` 的站点保持原选择，修改默认模板不会改变已有 `config/user/` 或旧快照。

切换到系统字体（不发起字体请求）：

```yaml
fonts:
  source: system
  family: system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif
  weight: normal
```

从旧站（显式 `system`、自定义 CDN `cssUrl` 或 `google`）迁移到内置文楷时，把 `config/user/site.yml` 的 `fonts` 段替换为上面的内置文楷配置，重新 `npm run build` 验证；想恢复时把原 `fonts` 段改回，或删除 `fonts` 段（回退到 `system`）。动态后台「站点设置 → 字体」会显示实际生效来源，保存时完整写回 `source`、`cssUrl`、`family`、`weight`、`preload`；旧 D1 快照缺少 `fonts` 时保持系统字体。

默认示例的实测数据（离线、1280×800 首次加载）：

- 静态包总增量约 9.47 MB（194 个 woff2 分片 9,250,348 字节 + 合并 CSS 210,526 字节 + 许可 5,409 字节）。
- 冷启动字体请求 21 个共 1,249,130 字节；全站本地请求 29 个共 1,876,266 字节，外部字体请求 0。
- 布局偏移 CLS 约 0.0003。默认常规样式表加载与 `font-display: swap`；弱网阻塞明显时可把 `fonts.preload` 设为 `true` 对比。

## 外部请求与隐私

- **站点图标**：`icons.mode: favicon` 会向第三方 favicon 服务请求图标，请求包含收藏站点 URL，服务商可能据此得知你收藏了哪些站点；`icons.mode: manual` 只使用配置中的 Font Awesome 图标，不请求 favicon 服务。`icons.region: com | cn` 控制优先使用 `gstatic.com` 还是 `gstatic.cn`（缺省回退 `com`）。单站点可用 `faviconUrl`（远程地址或 `assets/` 本地路径）覆盖，优先级 `faviconUrl` > `forceIconMode` > 全局 `icons.mode`。
- **字体**：内置文楷从站点自身加载；`source: css` 会请求 `fonts.cssUrl` 指向的地址；`source: google` 会请求 Google Fonts；`source: system` 不发起字体请求。
- **样式与图标资源**：以构建产物 `dist/` 的实际引用为准；使用第三方 CDN 的版本或配置会由浏览器请求对应 CDN。
- **RSS / GitHub 同步**：启用文章 RSS、GitHub 仓库统计与贡献热力图时，`npm run sync`、`npm run dev` 与 GitHub Pages 部署工作流会访问对应 RSS 源与 GitHub，请求来自你的构建环境（本机或 CI），不经过 MeNav 作者的服务器；`npm run build` 与 `npm run dev:offline` 不刷新这些数据。
- **动态后台数据**：导航数据保存在你自己的 Cloudflare D1，公开站为静态快照，管理台受 Cloudflare Access 保护。

## 静态配置与动态后台

两种形态是互斥的内容源，不要混用：

- 静态构建（`npm run build` / `npm run dev`）只读取 `config/user/`（不存在时读取 `config/_default/`）与本地 `content/`，不读取 D1。
- 动态公开站构建（`npm run build:snapshot` 或 `MENAV_SNAPSHOT_FILE`）只使用 D1 快照，不读取仓库里的 `config/user/`、`content/` 与 `bookmarks/`。

**静态 → 动态导入**：先 `npm run config:doctor` 确认配置有效，运行 `npm run backend:seed` 生成 `workers/.seed.json`，在管理台「数据与备份」先导出当前备份，再通过「导入备份 JSON」导入并点击「立即发布」。已有页面时需确认替换，替换前系统会自动保存历史快照。

**备份**：管理台「数据与备份」可导出 `GET /api/export` 的 JSON 备份；替换类操作自动保留最近 5 份历史快照；数据库级备份使用 `npx wrangler d1 export <d1-name> --remote --output=backup.sql`（低峰执行）。

**回退**：内容回退用管理台「数据与备份 → 历史快照与回滚」；Worker 回退用 `npx wrangler rollback <version-id>`；数据库回退用 `npx wrangler d1 time-travel restore`（原地覆盖，执行前先导出备份）。

**动态 → 静态迁移**：从管理台导出备份 JSON 后运行 `npm run backend:export-yaml -- <导出JSON路径> --out config/user`，还原 `site.yml` 与 `pages/*.yml` 并写回本地图片；衍生缓存不导出，静态构建会重新同步。完整契约见 [动态后端手册](backend.md)。

## site.yml 常用字段

schema 覆盖的顶层字段：`title`、`description`、`keywords`、`author`、`favicon`、`logo_text`、`logo`、`footer`、`url`、`og`、`admin_url`、`icons`、`security`、`theme`、`fonts`、`profile`、`rss`、`github`、`social`、`navigation`。

1. **基础信息**：`title`、`description`、`keywords`、`author`、`favicon`、`logo_text`、`logo`、`footer` 为字符串（`logo` 可为 `null`）。
2. **站点地址与分享卡片**：`url` 为公开地址（子路径部署建议以 `/` 结尾）；填写后输出 canonical 与 `og:url`，并作为相对 `og.image` 的解析基准。`og.image` 可填绝对地址或 `assets/` 本地路径（默认 `assets/preview_dark.png`）；本地图需同时有有效的 `url`/`og.url` 才输出绝对地址。`admin_url` 配置后静态站右下角显示「管理」悬浮按钮。
3. **安全策略**：`security.allowedSchemes` 默认允许 `http/https/mailto/tel` 与相对链接；其他 scheme 会降级为 `#` 并告警。
4. **主题**：`theme.mode: dark | light | system`；用户手动切换后写入 localStorage 并覆盖默认值。
5. **欢迎信息与社交**：`profile.title`、`profile.subtitle` 对应首页顶部标题与副标题；`social[]` 每项支持 `name`、`url`、`icon`。
6. **RSS**：`rss.*` 仅用于 `npm run sync-articles`；`rss.cacheDir` 默认 `dev`（已 gitignore）；每来源默认抓取 8 篇，可用 `rss.articles.perSite` 或 `RSS_ARTICLES_PER_SITE` 调整。
7. **GitHub**：`github.username` 用于 projects 页贡献热力图；`github.heatmapColor` 为主题色；`github.cacheDir` 默认 `dev`；仓库统计由 `npm run sync-projects` 抓取。

## 未知字段处理策略

- `site.yml` 顶层、`navigation[]` 与 `navigation[].submenu[]`、`pages/*.yml` 顶层字段严格校验，未声明字段会报错。
- 分类节点（`categories`、`subcategories`、`groups`、`subgroups`）与 `sites[]` 允许扩展元数据（例如 `stars`、`language`、`publishedAt`）。
- 遇到「不支持的字段」先检查拼写，或确认是否应放在允许扩展的位置。

## 旧站升级

- 旧版单文件配置 `config.yml` / `config.yaml`、`navigation.yml` 不再读取，迁移步骤见 [2026-12-31 迁移说明](migrations/2026-12-31.md)。
- 页面模板、`navigation[].active` 与 `home` 特例的变更见 [2025-12-27 迁移说明](migrations/2025-12-27.md)。
- 图标模式与站点级图标覆盖的变更见 [2026-01-02 迁移说明](migrations/2026-01-02.md)。
- 升级后先运行 `npm run config:doctor` 与 `npm run build`；失败时保留原 `config/user/` 与原始书签文件，按诊断片段修复或回退到升级前提交。
