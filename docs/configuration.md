# 配置指南

## 目录

- [目录概述](#目录概述)
- [配置目录结构](#配置目录结构)
- [配置加载机制](#配置加载机制)
- [推荐用法](#推荐用法)
- [模块化配置文件](#模块化配置文件)
  - [网站基础配置](#网站基础配置)
  - [页面配置](#页面配置)
- [配置详解](#配置详解)
  - [site.yml 常用字段](#siteyml-常用字段)
  - [pages/ 页面配置](#pages-页面配置)
  - [多层级嵌套配置（2-4层）](#多层级嵌套配置2-4层)
  - [未知字段处理策略](#未知字段处理策略)
- [配置优先级](#配置优先级)
- [配置示例](#配置示例)
- [最佳实践](#最佳实践)

## 目录概述

`config` 目录包含 MeNav 项目的所有配置文件，采用模块化的 YAML 格式组织。这些配置文件定义了网站的内容、结构、布局和功能，是定制个人导航站的核心。

## 配置目录结构

配置系统采用分层结构，清晰分离默认配置和用户配置：

```
config/
├── _default/           # 默认配置目录（完整示例）
│   ├── site.yml        # 默认网站基础配置（含导航配置）
│   └── pages/          # 默认页面配置
│       ├── common.yml   # 示例：默认首页（navigation 第一项）
│       ├── projects.yml # 项目页
│       ├── articles.yml # 文章页
│       ├── content.yml  # Markdown 内容页
│       └── bookmarks.yml # 书签页
├── templates/
│   └── minimal/        # 最小个人模板（新站推荐，仅含常用与书签）
│       ├── site.yml
│       └── pages/
│           ├── common.yml
│           └── bookmarks.yml
└── user/               # 用户配置目录（覆盖默认配置）
    ├── site.yml        # 用户自定义网站配置（含导航配置）
    └── pages/          # 用户自定义页面配置
        ├── common.yml  # 示例：与 navigation 第一项对应
        ├── content.yml # Markdown 内容页
        └── ...
```

`config/templates/minimal/` 只作为 `npm run init-config -- --template minimal` 的复制来源，不参与运行时配置加载。

## 配置加载机制

MeNav 配置系统采用"完全替换"策略（不合并），按以下优先级选择**唯一**的一套配置目录：

1. 若存在 `config/user/`，则只加载该目录下的配置，并**完全忽略** `config/_default/`
2. 否则加载 `config/_default/` 作为默认配置

也就是说：`config/user/` 一旦存在，就需要包含一套完整的配置（例如 `site.yml` 与必要的 `pages/*.yml`），系统不会把缺失部分从默认配置补齐。

### 配置诊断（只读）

```bash
npm run config:doctor                         # 检查当前生效的配置目录
npm run config:doctor -- --dir config/user    # 指定配置目录
npm run config:doctor -- --dir config/templates/minimal
```

`config:doctor` 只读检查，不写入任何文件；有错误时退出码为 1，仅提示时退出码为 0。每条诊断都包含：文件、字段、关联的 `navigation.id`（能确定时）、原因和可直接粘贴的最小修复片段。

覆盖场景：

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

`npm run init-config` 初始化前会对模板执行同一套诊断校验；已有 `config/user/` 时只输出只读诊断提示，不会自动修复。任何自动修复都应先展示差异并备份原配置；当前版本不提供自动修复。

### 静态配置与动态后台：导入、备份与回退

静态 YAML 形态与动态后台形态是两种互斥的内容源，不要混用：

- 静态构建（`npm run build` / `npm run dev`）只读取 `config/user/`（不存在时读取 `config/_default/`）与本地 `content/`，不读取 D1。
- 动态公开站构建（`npm run build:snapshot` 或 `MENAV_SNAPSHOT_FILE`）只使用 D1 快照，不读取仓库里的 `config/user/`、`content/` 与 `bookmarks/`。修改 `config/user/` 不会改变动态站点。

**静态 → 动态导入**：

1. 先运行 `npm run config:doctor` 确认静态配置有效。
2. 运行 `npm run backend:seed` 生成 `workers/.seed.json`（读取当前配置目录的导航、站点、字体、正文与本地图片）。
3. 登录管理台，在「数据与备份」先导出当前备份，再通过「导入备份 JSON」导入 `workers/.seed.json`；已有页面时需确认替换，替换前系统会自动把当前内容存入历史快照。
4. 点击「立即发布」，并在发布后核对公开站版本。

**备份**：管理台「数据与备份」可导出 `GET /api/export` 的 JSON 备份；替换类操作会自动保留最近 5 份历史快照。数据库级备份使用 `npx wrangler d1 export <d1-name> --remote --output=backup.sql`（低峰执行）。

**回退**：

- 内容回退：管理台「数据与备份 → 历史快照与回滚」一键回滚；回滚前会把当前内容保存为 `rollback-backup`，回滚作为一次新编辑提交，公开站只在发布核对通过后更新。
- 代码/Worker 回退：`npx wrangler rollback <version-id>`；Pages 控制台回滚后，后台或 `npm run backend:verify` 会按实际部署产物对齐版本。
- 数据库回退：`npx wrangler d1 time-travel restore` 会原地覆盖，执行前务必先导出备份。

**动态 → 静态迁移**：从管理台导出备份 JSON 后运行 `npm run backend:export-yaml -- <导出JSON路径> --out config/user`，会还原 `site.yml` 与 `pages/*.yml` 并写回本地图片；衍生缓存不导出，静态构建会重新同步。完整契约与回滚细节见 [动态后端运维手册](backend.md)。

## 推荐用法

为避免文档与配置字段长期不同步，建议按以下方式使用与维护：

1. **首次使用**：新站推荐运行 `npm run init-config -- --template minimal`，从 `config/templates/minimal/` 初始化只含「常用」与「书签」的 `config/user/`（内置霞鹜文楷、本地 Font Awesome 图标、不请求外部图标，不含作者个人信息、社交链接、RSS/GitHub 聚合）。无参数兼容路径 `npm run init-config` 仍从 `config/_default/` 复制完整示例配置。`config/user/` 已存在时两种方式都只跳过、不覆盖、不补齐缺失文件。
2. **字段与结构的权威参考**：
   - 全局配置：[`_default/site.yml`](../config/_default/site.yml)
   - 页面配置：[`_default/pages/`](../config/_default/pages/)
3. **多层级嵌套书签示例**：[`_default/pages/bookmarks.yml`](../config/_default/pages/bookmarks.yml)（包含2层、3层、4层结构示例；`subgroups` 可参考下方说明或由导入脚本生成）

## 模块化配置文件

### 网站基础配置

`site.yml` 定义网站的基本信息和全局设置：

- 网站标题、描述和关键词
- 作者信息和版权声明
- 字体配置、图标模式等全局设置
- 全局元数据和站点参数
- 个人资料和社交媒体链接
- 导航菜单配置（侧边栏导航项、页面标题和图标、页面顺序和可见性）

> **注意**：导航配置仅支持写在 `site.yml` 的 `navigation` 字段中。

### 页面配置

`pages/` 目录下的配置文件定义各个页面的内容：

- `common.yml`: 示例首页（本质上是普通页面；首页由 navigation 第一项决定，不要求必须叫 home）
- `projects.yml`: 项目展示配置
- `articles.yml`: 文章列表配置
- `content.yml`: Markdown 内容页
- `bookmarks.yml`: 书签页面配置
- 其他自定义页面配置（可按需新增/删除；与 `site.yml -> navigation[].id` 对应）

## 配置详解

本章节用于补齐"怎么配才是对的"这类细节说明。为了避免示例长期过时，字段与结构的权威参考始终以默认配置为准：

- 全局配置：[`_default/site.yml`](../config/_default/site.yml)
- 页面配置：[`_default/pages/`](../config/_default/pages/)

### site.yml 常用字段

`site.yml` 会经过 `src/lib/config/schema/site.ts` 校验；字段类型与可选值以 schema 和默认配置保持一致。schema 覆盖的顶层字段包括：`title`、`description`、`keywords`、`author`、`favicon`、`logo_text`、`logo`、`footer`、`url`、`og`、`admin_url`、`icons`、`security`、`theme`、`fonts`、`profile`、`rss`、`github`、`social`、`navigation`。常用项如下：

1. **基础信息**
   - `title`、`description`、`keywords`、`author`：字符串，用于站点标题、描述、关键词与署名
   - `favicon`、`logo_text`、`logo`、`footer`：字符串（`logo` 也可为 `null`），用于站点图标、Logo 文本和页脚
   - `url`：可选的站点公开地址（http/https 完整地址；子路径部署建议以 `/` 结尾，如 `https://user.github.io/menav/`）；填写后输出 canonical 与 `og:url`，并作为相对 `og.image` 的解析基准
   - `og`：可选的分享卡片设置；`og.image` 为分享图，可填 http/https 绝对地址（原样输出）或 `assets/` 下的本地路径（不填默认 `assets/preview_dark.png`，构建时复制到产物）；本地图需同时配置有效的 `url`/`og.url` 才输出绝对地址，缺少站点地址或本地图文件不存在时不输出 `og:image`/`twitter:image`，`twitter:card` 降级为 `summary`，避免输出相对或失效地址；`og.url` 可覆盖 `url` 作为 canonical 与相对图片解析基准，`og.type` 默认 `website`。旧配置没有 `url`/`og` 时自动用默认值，无需迁移；形态二种子会把本地分享图收入快照资产，旧快照缺少对应图片资产时同样省略图片标签
   - `admin_url`：可选的 http/https 完整地址；静态形态配置后公开站右下角显示「管理」悬浮按钮，动态形态由构建自动使用 `MENAV_BACKEND_URL`

2. **图标模式（隐私相关）**
   - `icons.mode: favicon | manual`
   - `favicon`：会请求第三方服务（Google）获取站点 favicon，失败自动回退到 Font Awesome 图标
   - `manual`：使用手动 Font Awesome 图标，不请求 favicon 第三方服务；字体等其他外部请求仍取决于 `fonts` 与静态资源托管配置
   - `icons.region: com | cn`（随包默认配置为 `cn`；配置缺省时程序回退 `com`）
     - `com`：优先使用 `gstatic.com`（国际版），失败后回退到 `gstatic.cn`（中国版）
     - `cn`：优先使用 `gstatic.cn`（中国版），失败后回退到 `gstatic.com`（国际版）
     - 说明：如果你在中国大陆且访问 gstatic.com 较慢，建议设置为 `cn` 以提升图标加载速度
   - 站点级覆盖（可选，写在 `pages/*.yml` 的每个 `sites[]` 节点上）：
     - `faviconUrl`：为单个站点指定图标链接（可远程或本地相对路径；本地建议以 `assets/` 开头，构建会复制到静态产物同路径），优先级最高
     - `forceIconMode: favicon | manual`：强制该站点使用指定模式（不设置则跟随全局 `icons.mode`）
     - 优先级：`faviconUrl` > `forceIconMode` > 全局 `icons.mode`
     - 示例：
       ```yml
       sites:
         - name: 'Ant Design'
           url: 'https://ant.design/'
           icon: 'fas fa-th'
           forceIconMode: manual # 强制使用手动图标，绕过 favicon 默认"地球"图标
         - name: 'Example'
           url: 'https://example.com/'
           faviconUrl: 'https://example.com/favicon.png' # 单站点自定义 favicon
       ```

3. **安全策略（链接白名单）**
   - `security.allowedSchemes`：允许在页面中渲染为可点击链接的 URL scheme 白名单
   - 默认仅允许：`http/https/mailto/tel` + 所有相对链接（`#`、`/`、`./`、`../`、`?` 开头）
   - 其他 scheme 会被安全降级为 `#` 并输出告警；如需支持 `obsidian://`、`vscode://` 等协议，可在此显式放行

4. **字体**
   - `fonts`：对象，用于设置全站基础字体（`body` 等）
   - `fonts.source: css | google | system`（分别表示字体 CSS、Google Fonts、系统字体；未配置或为空时默认 `system`，不发起字体请求，用于兼容旧配置与旧快照）
   - `fonts.cssUrl`、`fonts.family`：字符串；`fonts.weight`：字符串或数字；`source: css` 需要 `cssUrl`，`source: google` 需要 `family`（缺失时不发起 Google Fonts 请求），`css`/`system` 缺省 `family` 使用系统字体栈
   - 可选 `fonts.preload: true`：用 `preload + onload` 的方式非阻塞加载外链字体 CSS（更利于首屏性能）；内置文楷默认 `false`，使用常规样式表加载与 `font-display: swap`
   - 新站默认使用随仓库提供的内置霞鹜文楷（`lxgw-wenkai-webfont@1.7.0`，OFL-1.1）：
     ```yaml
     fonts:
       source: css
       cssUrl: ./assets/fonts/wenkai/style.css
       family: LXGW WenKai, system-ui, sans-serif
       weight: normal
       preload: false
     ```
   - 构建时仅在 `source: css` 且 `cssUrl` 为内置相对地址 `./assets/fonts/wenkai/style.css` 时，从依赖复制 400/700 字重的 woff2 分片并合并两份 CSS 到 `assets/fonts/wenkai/`（同时复制 `OFL.txt` 与 `LICENSE`）；浏览器按 `unicode-range` 只请求当前页面用到的分片，不预载全部字体。字体加载失败时按 `family` 回退到 `system-ui, sans-serif`。
   - 已显式选择 `system`、自定义 `cssUrl` 或 `google` 的站点保持原选择；修改默认模板不会改变已有 `config/user/` 或旧快照。
   - 首页副标题（渐变发光样式）使用全站基础字体（跟随 `fonts` 配置）

5. **主题（默认明暗模式）**
   - `theme.mode: dark | light | system`
   - `dark/light`：首屏默认主题；用户点击按钮切换后会写入 localStorage 并覆盖该默认值
   - `system`：跟随系统 `prefers-color-scheme`；用户手动切换后同样会写入 localStorage 并停止跟随

6. **顶部欢迎信息与社交链接**
   - `profile`：对象；`profile.title` / `profile.subtitle` 为字符串，分别对应首页顶部主标题与副标题
   - `social`：数组；每一项支持 `name`、`url`、`icon` 字符串，用于侧边栏底部社交链接

7. **导航**
   - `navigation[]`：数组；每项支持 `id`、`name`、`icon` 字符串，以及可选的 `hidden` 布尔值与 `submenu` 子菜单数组
   - `id` 必填、唯一，必须匹配 `^[a-z][a-z0-9-]*$`，并与 `pages/<id>.yml` 对应（例如 `id: common` 对应 `pages/common.yml`）
   - `hidden: true` 用于隐藏页：页面仍可通过 `/?page=<id>` 访问，也会进入运行时路由和搜索索引，但不会显示在侧边栏主导航或子菜单中
   - 默认首页由 `navigation` 数组顺序决定：**第一项即为首页（默认打开页）**，不再使用 `active` 字段
   - 图标使用 Font Awesome 类名字符串（例如 `fas fa-home`、`fab fa-github`）
   - 导航显示顺序与数组顺序一致，可通过调整数组顺序改变导航顺序
   - 可选 `submenu`：数组，每项支持 `name`、`icon`、`slug`，用于在侧边栏子菜单面板中渲染页面分类锚点（`slug` 对应页面内分类锚点 id，点击滚动定位到对应分类）
   - `submenu` 的优先级：显式配置时始终使用配置值，不会被对应页面的 `categories` 覆盖；未配置时才根据该页面的顶层分类自动生成，并沿用分类的 `name`、`icon` 与 `slug`

8. **RSS（articles Phase 2）**
   - `rss.*`：仅用于 `npm run sync-articles`（联网抓取 RSS/Atom 并写入缓存）
   - `npm run build` 和 `npm run generate` 默认离线，不刷新缓存；需要联网刷新时先运行 `npm run sync` 或单独运行 `npm run sync-articles`；无缓存时 `articles` 页面会回退到站点入口展示
   - articles 页面会按 `articles.yml` 的分类进行聚合展示：某分类下配置的来源站点，其文章会显示在该分类下
   - 抓取条数默认：每个来源站点抓取最新 8 篇（可通过 `site.yml -> rss.articles.perSite` 或 `RSS_ARTICLES_PER_SITE` 调整）
   - 默认配置已将 `rss.cacheDir` 设为 `dev`（仓库默认 gitignore），避免误提交缓存文件；可按需改为自定义目录
   - GitHub Pages 部署工作流会在构建前执行 `npm run sync`，其中包含 `sync-articles`，并支持定时触发（默认每天 UTC 02:00；可在 `.github/workflows/deploy.yml` 调整）

9. **GitHub（projects 热力图，可选）**
   - `github.username`：你的 GitHub 用户名（用于 projects 页面标题栏右侧贡献热力图）
   - `github.heatmapColor`：热力图主题色（不带 `#`，例如 `339af0`）
   - `github.cacheDir`：projects 仓库元信息缓存目录（默认 `dev`，仓库默认 gitignore）
   - projects 仓库统计信息（language/stars/forks）由 `npm run sync-projects` 自动抓取并写入缓存；`npm run build` 默认不联网
   - GitHub Pages 部署工作流会在构建前执行 `npm run sync`，其中包含 `sync-projects` 和 `sync-heatmap`，并支持定时触发（默认每天 UTC 02:00；可在 `.github/workflows/deploy.yml` 调整）

#### 字体切换、迁移与恢复

已有站点如果显式写了 `fonts.source: system`、自定义 `cssUrl` 或 `google`，升级后保持原选择，不会静默替换已有 CDN 地址。想改用站点自带的霞鹜文楷时，手动替换 `config/user/site.yml` 的 `fonts` 段：

```yaml
fonts:
  source: css
  cssUrl: ./assets/fonts/wenkai/style.css
  family: LXGW WenKai, system-ui, sans-serif
  weight: normal
  preload: false
```

恢复系统字体或保留原 CDN 地址时，把原来的 `fonts` 段改回即可；也可以直接删除 `fonts` 段，缺失时会按 `system` 兼容兜底，不会自动切换成文楷。修改后运行 `npm run build` 或 `npm run check` 验证。

动态后台的「站点设置 → 字体」会显示实际生效的来源（未配置时显示「系统字体」），保存时完整写回 `source`、`cssUrl`、`family`、`weight`、`preload`；旧 D1 快照缺少 `fonts` 时保持系统字体，不会混入默认文楷值。

默认示例的实测数据（离线、1280×800 首次加载）：

- 静态包总增量约 9.47 MB（未压缩：194 个 woff2 分片 9,250,348 字节 + 合并 CSS 210,526 字节 + 许可 5,409 字节；分片本身已压缩，gzip 后约 9.26 MB）。
- 冷启动字体请求 21 个：1 个 CSS 210,526 字节 + 20 个按字形请求的 woff2 共 1,038,604 字节，合计 1,249,130 字节；全站本地请求 29 个共 1,876,266 字节，外部字体请求 0。
- 布局偏移 CLS 约 0.0003。默认使用常规样式表加载和 `font-display: swap`；若弱网下首屏阻塞明显，可再把 `fonts.preload` 设为 `true` 对比。

### pages/ 页面配置

页面配置位于 `pages/*.yml`，每个文件对应一个页面内容，并经过 `src/lib/config/schema/page.ts` 校验；schema 覆盖的页面字段包括：`title`、`subtitle`、`template`、`categories`、`content`；站点列表写在分类节点的 `sites` 中。文件名与导航 `id` 对应：

- `pages/common.yml`：示例首页（通常是 `categories -> sites`）
- `pages/projects.yml` / `articles.yml`：示例页面（可按需删改）
- `pages/bookmarks.yml`：书签页（通常由导入脚本生成，也可以手动维护）

> 提示：自定义页面时，先在 `site.yml` 的 `navigation` 中增加一个 `id`，再创建同名的 `pages/<id>.yml`。
>
> `pages/*.yml` 必须由 `navigation[]` 声明；未声明的页面文件会让构建报错。若页面需要存在但不显示在侧边栏，请在对应导航项写 `hidden: true`。
>
> 支持"可删除"：如果 `navigation` 中存在某个页面 `id`，但 `pages/<id>.yml` 不存在，构建仍会生成该页面（标题回退为导航名称、分类为空、模板默认使用通用 `page`）。
>
> 常用字段：`title`、`subtitle` 为字符串；`template` 可选 `page | projects | articles | bookmarks | content | search-results`；`categories` 为数组；`content.file` 为字符串。
>
> 站点字段：每个 `sites[]` 支持 `name`、`url`、`icon`、`description`、`faviconUrl`、`forceIconMode`、`external`、`style`、`type`；其中 `forceIconMode: favicon | manual`，`external` 为布尔值，其余为字符串。
>
> 站点描述建议简洁（例如不超过 30 个字符），以保证卡片展示更美观。

#### 通用 page 页面配置（推荐，用于 friends 等普通页面）

对不需要特殊渲染的页面（例如"友链/朋友"页），建议使用通用 `page` 模板，并保持 `categories -> sites`（可选更深层级）：

```yaml
title: 示例页面
subtitle: 示例副标题
template: page

categories:
  - name: 示例分类
    icon: fas fa-folder
    sites:
      - name: 示例站点
        url: https://example.com
        icon: fas fa-link
        description: 示例描述
```

页面站点列表必须写在 `categories[].sites` 或更深层级中；页面顶层 `sites` 已不再支持。

#### 内容页（template: content）

内容页用于承载"关于 / 帮助 / 使用说明 / 更新日志 / 迁移指南 / 隐私说明"等纯文本内容。

配置要点：

- `template: content`
- `content.file`：指向本地 Markdown 文件路径（推荐放在 `content/` 下）
- Markdown 会在**构建期**渲染为 HTML（不是运行时 fetch）
- 当前约束：
  - 禁止 raw HTML（避免 XSS）
  - 禁止图片（`![]()` 不会输出 `<img>`；本期不支持图片/附件）
  - 链接会按 URL scheme 白名单策略处理：
    - 默认允许：`http/https/mailto/tel` + 所有相对链接（`#`、`/`、`./`、`../`、`?` 开头）
    - 其他 scheme 会被安全降级为 `#`（可用 `site.yml -> security.allowedSchemes` 显式放行）

示例（以 about 页面为例）：

```yml
# config/user/pages/about.yml
title: 关于
subtitle: 项目说明
template: content

content:
  file: content/about.md
```

对应内容文件：

```text
content/about.md
```

### 多层级嵌套配置（2-4层）

书签与分类支持 2~4 层嵌套，用于更好组织大量站点。建议直接参考默认示例：

- 多层级结构示例：[`_default/pages/bookmarks.yml`](../config/_default/pages/bookmarks.yml)（包含2层、3层、4层结构示例）

层级命名约定（自顶向下）：

1. `categories`：顶层分类
2. `subcategories`：子分类
3. `groups`：分组
4. `subgroups`：子分组
5. `sites`：站点（叶子节点）

若你需要第 4 层（`subgroups`），结构示例（片段）：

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

#### 向后兼容性

- `categories`、`subcategories`、`groups`、`subgroups` 每层均支持 `name`、`icon`、`slug`、`sites`，并允许继续嵌套下一层
- 显式 `slug` 优先保留并计入已用值；未提供时按 `name` 自动生成，同一页面内同名分类依次追加 `-2`、`-3`，自动生成会避开所有显式值
- 原有二层结构（`categories -> sites`）无需修改即可继续使用
- 系统会自动识别层级结构并匹配对应的模板/样式
- 允许在同一份配置中混用不同层级（例如某些分类是二层，某些分类是三/四层）

### 未知字段处理策略

配置校验会优先暴露容易由拼写错误或旧字段残留导致的问题：

- `site.yml` 的顶层字段严格校验；未在 schema 中声明的字段会报错。
- `navigation[]` 与 `navigation[].submenu[]` 字段严格校验；未声明字段会报错。
- `pages/*.yml` 的页面顶层字段严格校验；未声明字段会报错。
- 分类节点（`categories`、`subcategories`、`groups`、`subgroups`）允许扩展元数据，方便导入工具或外部数据源保留额外信息。
- `sites[]` 条目允许扩展元数据，例如 projects/RSS 缓存产生的 `stars`、`language`、`publishedAt` 等字段。

如果遇到"不支持的字段"错误，请先检查字段是否拼写错误，或是否应移动到 `sites[]` / 分类节点等允许扩展的位置。

## 配置优先级

MeNav 配置系统采用"完全替换"策略：只会选择一套目录加载，不会把 `config/user/` 与 `config/_default/` 混合合并。

- 若存在 `config/user/`：只加载 `config/user/`，并**完全忽略** `config/_default/`
- 否则：加载 `config/_default/`

在"同一套目录"内，各文件的关系是：

- `site.yml`：站点全局配置（包含 `navigation` 等）
- `pages/*.yml`：各页面配置（文件名需与 `navigation.id` 对应）

## 配置示例

### 网站配置示例 (site.yml)

```yaml
# 网站基本信息
title: '我的个人导航'
description: '个人收藏的网站导航页'
keywords: '导航,网址,书签,个人主页'

# 个人资料配置
profile:
  title: '个人导航站'
  subtitle: '我收藏的精选网站'

# 字体：默认使用站点自带的霞鹜文楷（不请求外部字体域）
fonts:
  source: css
  cssUrl: ./assets/fonts/wenkai/style.css
  family: LXGW WenKai, system-ui, sans-serif
  weight: normal
  preload: false

# 切换回系统字体（不发起字体请求）
# fonts:
#   source: system
#   family: system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif
#   weight: normal

# 使用第三方字体 CSS（会向该域名发起请求）
# fonts:
#   source: css
#   cssUrl: 'https://fontsapi.zeoseven.com/292/main/result.css'
#   preload: true
#   family: 'LXGW WenKai'
#   weight: normal

# 社交媒体链接
social:
  - name: 'GitHub'
    url: 'https://github.com/username'
    icon: 'fab fa-github'
  - name: 'Twitter'
    url: 'https://twitter.com/username'
    icon: 'fab fa-twitter'

# 导航配置
navigation:
  - name: '常用'
    icon: 'fas fa-star'
    id: 'common'
  - name: '项目'
    icon: 'fas fa-project-diagram'
    id: 'projects'
  - name: '文章'
    icon: 'fas fa-book'
    id: 'articles'
  - name: '书签'
    icon: 'fas fa-bookmark'
    id: 'bookmarks'
  - name: '实验页'
    icon: 'fas fa-flask'
    id: 'labs'
    hidden: true # 不显示在侧边栏，但可通过 /?page=labs 访问
```

### 通用页面配置示例（例如 common.yml）

```yaml
# 页面分类配置
categories:
  - name: '常用工具'
    icon: 'fas fa-tools'
    sites:
      - name: 'Google'
        url: 'https://www.google.com'
        description: '全球最大的搜索引擎'
        icon: 'fab fa-google'
      - name: 'GitHub'
        url: 'https://github.com'
        description: '代码托管平台'
        icon: 'fab fa-github'

  - name: '学习资源'
    icon: 'fas fa-graduation-cap'
    sites:
      - name: 'MDN Web Docs'
        url: 'https://developer.mozilla.org'
        description: 'Web开发技术文档'
        icon: 'fab fa-firefox-browser'
```

## 最佳实践

1. **目录结构**:
   - 总是在 `config/user/` 目录下创建您的配置
   - 不要直接修改 `config/_default/` 中的文件

2. **文件命名**:
   - 页面文件名必须与 `navigation[].id` 一致，例如 `id: tools` 对应 `pages/tools.yml`
   - `navigation[].id` 使用小写字母、数字和连字符，并以小写字母开头
   - 如果旧页面文件没有导航入口，要么补一个 `navigation` 项，要么删除该页面文件；隐藏页使用 `hidden: true`

3. **配置管理**:
   - 利用模块化结构分类管理配置
   - 新站建议先运行 `npm run init-config -- --template minimal`，再修改 `config/user/`；需要完整示例时使用无参数 `npm run init-config`
   - 定期备份您的用户配置

4. **配置验证**:
   - 修改配置后先运行 `npm run config:doctor` 查看只读诊断与最小修复片段
   - 修改配置后运行 `npm run check`（快速检查：lint + 单元测试 + 构建 + 审计 + 类型检查）
   - 若修改了运行时交互、路由、搜索或页面 DOM 契约，再运行 `npm run check:browser`
   - 需要本地预览时运行 `npm run dev`；如果只想离线使用现有缓存，运行 `npm run dev:offline`（命令入口见 [`../README.md#快速开始`](../README.md#快速开始)）
   - 确保 YAML 语法正确无误
