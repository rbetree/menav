# 固定版本生成器评估

结论：**保留完整仓库部署路径，暂不拆分独立 starter**。隔离样例验证了「内容仓库 + 固定版本生成器」可以构建出与完整仓库一致的站点，也能完成无损的升级与回滚；但生成器仍需携带几乎全部模板、样式、脚本与运行时，形成第二套需要长期维护和发布的完整源包。本页记录盘点、对照数据与重启条件。

## 生成器需要补齐的内容

当前 npm 包 `menav@2.0.0` 只发布 `dist-node`：共 44 个文件（`dist-node/index.cjs`、40 个 `.d.ts` 类型声明、`package.json`、`README.md`、`LICENSE`）。静态站点构建还缺少以下内容，试验用生成器原型全部补齐后为 172 个文件（解包 1.2 MB，tgz 约 641 KB）：

| 类别           | 当前 npm 包                                                                   | 生成器原型需要                                                                                                                                                   |
| -------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 模板           | 无                                                                            | `src/` 109 个文件：Astro 页面、组件、布局与 `src/lib` 构建期模块                                                                                                 |
| 样式           | 无                                                                            | `assets/style.css` 与 `assets/styles/` 共 23 个文件                                                                                                              |
| 构建脚本       | 无                                                                            | 13 个构建脚本：`build`、`clean`、`prepare-astro-public`、`build-runtime`、`run-astro-build`、`version-static-assets` 及其 `scripts/lib` 辅助与 `register-ts.cjs` |
| 搜索           | 仅导出 `buildSearchIndex()`                                                   | 浏览器运行时 `src/runtime/`、拼音匹配脚本 `assets/pinyin-match.ts` 与索引资源写入脚本                                                                            |
| 字体           | 依赖声明有 `@fortawesome/fontawesome-free@6.7.2`、`lxgw-wenkai-webfont@1.7.0` | 构建期复制逻辑：文楷 194 个 woff2 与 OFL/LICENSE、Font Awesome 8 个 webfont；缺任一依赖会直接失败                                                                |
| 授权           | 仅 `LICENSE`                                                                  | 另需 `docs/licenses/` 下 3 份 NOTICE（Font Awesome、pinyin-match、海报图标）                                                                                     |
| 默认配置与模板 | 无                                                                            | `config/_default/` 6 个文件与 `config/templates/minimal/` 3 个文件                                                                                               |
| Docker         | 无                                                                            | `docker/nginx/` 2 个配置                                                                                                                                         |
| Astro/TS 配置  | 无                                                                            | `astro.config.mjs`、`tsconfig.json`                                                                                                                              |

## 对照结果

两边使用同一份公开示例：`config/_default/` 复制为 `config/user/`，`content/` 与两张示例图片相同。完整仓库为当前 `integ/docs-3` 快照；starter 只含配置、内容、资源、锁文件、构建入口与工作流，依赖固定版生成器包。环境为 Windows 11、Node 24.22.3、npm 11.19.1、Docker 29.10.2（linux 容器）、2 核，npm 缓存已预热，耗时取多次运行的代表值。

| 指标                   | 完整仓库同步                                                       | 固定版生成器 starter                                               |
| ---------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| 顶层条目               | 31                                                                 | 10（含试验用 `vendor/` 本地包；真实 npm 发布后为 9）               |
| 版本控制文件数         | 438（含 6 个样例用户配置）                                         | 17（含 1 个本地 tarball）                                          |
| 首次安装               | `npm ci` 13.0s，315 个包，`node_modules` 294 MB                    | `npm install` 24.2s，198 个包，213 MB；已有锁文件后 `npm ci` 13.7s |
| 改第一条收藏           | 改 `config/user/pages/bookmarks.yml` 的 GitHub 条目 1 行，重建成功 | 同一文件同一行，重建成功                                           |
| 构建耗时（流水线内部） | 4.4–4.7s                                                           | 4.2–4.7s（外层含 npm 启动 5.1–6.0s）                               |
| 升级                   | `git fetch` + `git merge` 0.9s，`npm ci` 17.5s，构建 5.3s          | 改依赖版本 + `npm install` 1.8s，构建 5.6s                         |
| 回滚                   | `git revert` 0.3s，`npm ci` 16.4s，构建 5.6s                       | 恢复 `package.json` 与锁文件 + `npm ci` 13.7s，构建 6.0s           |
| 用户内容无损           | 升级、回滚前后 `config/user`、`content` 与样例资源 SHA-256 不变    | 同上，哈希一致                                                     |
| 构建输出               | 216 个文件，11.3 MB                                                | 216 个文件，11.3 MB                                                |

升级与回滚使用两个固定版本（2.0.0 → 2.1.0 → 2.0.0），2.1.0 在模板中增加一个 `<meta name="menav-generator">` 标记并提升版本号；完整仓库通过本地上游分支合并同一改动。

输出核对：

- 两边产物文件清单完全一致：`index.html`、`404.html`、`search-index.json`、`script.js`、`pinyin-match.js`、`assets/style.css`、`assets/fontawesome/`、`assets/fonts/wenkai/`（194 个 woff2、样式、`OFL.txt`、`LICENSE`）与示例图片。
- 同一版本下两边只有 `index.html` 与 `build-record.json` 不同：`index.html` 的差异仅为运行时配置时间戳与页面「更新于」时间来源，其余字节一致。
- 从 2.0.0 升到 2.1.0 只有 `index.html`（版本号与新增标记）和 `build-record.json`（构建时间）变化，其余 214 个文件字节一致；索引版本不变。
- 索引：`search-index.json` 为 schemaVersion 1，80 条，覆盖 `common`、`projects`、`articles`、`bookmarks` 四个页面；路由：`index.html` 含 `search-results` 与四个 `<template data-page-template>`，`pageRegistry` 为 `common`、`projects`、`articles`、`bookmarks`、`content`。
- Docker：starter 镜像构建 36s，镜像 124 MB，`nginx -t` 通过，容器健康检查为 healthy；`/`、`assets/style.css`、`search-index.json`、`script.js`、`pinyin-match.js`、`menav.svg`、文楷样式、`OFL.txt` 与 woff2 均返回 200 且字体 MIME 为 `font/woff2`，未知路径返回 404。nginx 配置随生成器版本下发。

## 原型做法与缺口

生成器原型把自身模板（`src/`、`scripts/`、`assets/`、`config/` 等）与 starter 的 `config/user/`、`content/`、`assets/`、`public/` 合并到 `.menav-build/` 工作区，通过目录链接复用 starter 的 `node_modules`，再调用现有构建管线并把 `dist/` 复制回 starter。这样做的原因是现有脚本以 `__dirname/..` 或 `process.cwd()` 作为仓库根，不能直接以 starter 为根。

尚未补齐的部分：

1. **仓库根参数化**：构建脚本需要显式项目根。原型的 `.menav-build` 工作区让页面「更新于」退化为文件修改时间（starter 本身已是 git 仓库，仍显示「来源：文件修改时间」），完整仓库显示「Git 提交记录」。
2. **常用命令入口**：原型只提供构建。`init-config`、`config:doctor`、`import-bookmarks`、`import-preview`、`sync`、`dev` 等命令同样依赖仓库根，需要逐项改成生成器子命令。
3. **发布与版本治理**：试验用 `file:./vendor/*.tgz` 固定版本，未验证 npm registry 发布、安装与回退；需要新的包发布流程和版本策略。
4. **依赖锁定**：生成器包固定了构建关键依赖（Astro 7.4.7、esbuild 0.28.1、字体包等）；根 `package.json` 的 `overrides` 不会作用于依赖包，starter 需要模板或生成器自带的锁定策略。
5. **双形态维护**：完整仓库与 starter 两套安装方式、文档与迁移路径需要长期同步维护。

## 决定与重启条件

保留完整仓库的部署能力，不拆分独立 starter。主要依据：

- 生成器原型仍需携带 `src/`、样式、脚本、运行时与字体复制逻辑，相当于再维护一份完整构建源包；完整仓库的同步演练已能保护用户内容、在冲突时停止并支持回退。
- starter 的收益集中在仓库条目更少、升级只需改依赖版本；构建耗时基本一致，首次安装体积与包数量下降有限，升级与回滚仍需重新安装依赖。
- 剩余的仓库根参数化、命令入口与发布流程工作量明显大于原型本身，当前没有足够需求支撑。

满足任一条件时重新评估：非技术用户规模明显增长且无法接受完整仓库；同步冲突成为高频问题且现有保护流程覆盖不足；生成器补齐常用命令并具备独立发布、升级与回滚演练证据。
