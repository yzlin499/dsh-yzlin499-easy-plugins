# AGENTS.md —— 给 AI 编码代理的项目说明

本文件给在仓库里工作的 AI 代理（以及人类开发者）提供项目约定。修改本仓库前请先读它。

## 项目是什么

`dsh-yzlin499-easy-plugins` 是一个 **DSH（DeepSeek Harness）插件包（bundle）合集**。
每个 `dsh-*/` 子目录是一个独立插件包，用 `dsh plugin` 一条命令安装，DSH 启动自动加载、
重启不丢。

面向使用者的说明在 [README.md](README.md)；本文件面向改代码的人和 AI 代理，
深度资料在 [Docs/](Docs/README.md)。三者分工不重复：**README 讲怎么用，本文件讲怎么改，Docs 讲为什么这么设计。**

## 查找插件（硬性要求）

找任何插件都必须同时核对三项指标：GitHub 的 Stars 量、npm 的下载量、作者的维护是否勤奋（最近发布 / 提交活跃度）。
调研结论必须给出这三项的具体数据与统计口径（如 30 天 / 周下载量、统计日期），缺任一项视为调研未完成。

## 当前插件

| 目录 / 包名 | 版本 | 一句话 | 有 Client 半侧 | 有测试 |
|---|---|---|---|---|
| `dsh-mcp-compat` | 0.16.0 | 读取标准 MCP 配置（**仅项目级**：`.mcp.json` / `opencode.json` / `.cursor/mcp.json` / `.codex/config.toml`；用户级交给官方 Connectors 页），挂载为 dsh-mcp-client 实例；按工作区门控工具（右键工作区 → MCP 工具…，同时管系统侧挂载的 MCP 服务器与插件追加的工具；DSH 自带内置工具不列出、始终启用），设置卡片可设「默认关闭」（按服务器 / 按插件工具），右侧栏「MCP 管理」面板可临时注入 / 手动调用。DSH 0.4 起工作区目录从默认环境 `environments.mainDirectory(defaultEnvironmentId)` 读取（旧版回退 `Workspace.path`）；0.4.1 PTC 根下 `getAll(agent)` 只返回 `run_code`，可见性/限制层改用候选目录 + `getRegistration(name, agent)` 探测，`mergeDeny`/`restrict` 永不传 `run_code` | 是 | 是 |
| `dsh-version-control` | 0.4.2 | 接入官方 `ui-sidebar-right` 的 Git / SVN 版本控制面板；trustedHosts 读 `webStartup`（旧版回退 `webRuntime`），`svnExecutable` 独立持久化到 `<DSH_HOME>/version-control.json`（旧版 settings 值一次性迁移） | 是 | 是 |
| `dsh-recent-tps` | 0.1.3 | 会话统计面板加一行「最近 30 秒速度」（同 id 顶替官方 `activity` 读数）；0.1.3 移除已失效的 `ChatSnapshot.legacy` 兜底，投影不可用时与官方一致隐藏 | 是 | 是 |
| `dsh-context-optimize` | 0.7.0 | 「上下文优化」会话模式（preset，继承官方 `ptc` / 智能体模式）：压缩后端换成卡片折叠 + 折叠准入，**默认 25% 水位自动折叠、保留近期约 16% 原文**（官方 0.4.0-alpha.2 起默认 0.9 / headroom 32768 且不再扣输出上限；本包显式 0.25 / 65536，阈值 = `min(W×0.25, W−65536)`）；主 agent 在 PTC 的 `run_code` 程序里通过 `tools.fold_context` / `tools.ask_folded` / `tools.expand_folded` 使用折叠工具（归档 = 内存 + `storages/context-optimize/spans` 磁盘索引，按 `exec.agent` 隔离，`output.render` 内容由 `inspect` 展示）；卡片 v2 带「结论 + 逐字证据 + 真 token 预算」；约束账本挂在系统提示词里且永不自动作废；`/fold-tree` 主动折叠并派新 agent 诊断整棵折叠树；侧边栏一页「上下文大纲」。**preset 必须逐行跟上官方 `ptc.patch.yml`**（`tool-registry-ptc`、`tool-cua` 用 `exposedTool: cua`；`tool-plugin-manager`/`market` 静态启用），`npm run check:preset` 是哨兵；准入闸门同时统计 `tool/call` 与 `tool/ptc-dispatch-start`；**0.4 起固定 `retainTail: true`、不再传 `compactionRetries`**，`npm run check:compaction` 用真实官方引擎实例化并验证压力阈值与摘要输出空间规则 | 是 | 是 |
| `dsh-ide-context` | 0.2.0 | IDE 上下文注入：`agent/pre-step` 里看本步认领的用户消息（`payload.messages`），按候选名（`mcpManager.list()` + 会话 cwd 向上项目的 `.mcp.json`/opencode/Codex 配置）用 `ctx.tools.getRegistration(name, agent)` 找可见的 `*__execute_tool` 路由工具（native / PTC 根通用且尊重 restrict），`signature` 变了才追加一行 `form: snapshot` 的 user 消息（`用户此刻在 IDE 状态:<相对路径>:<行>:<列>`，有选区是 `…:621:2-630:7`）；工作区没有该路由工具、IDE 报的项目与会话 cwd 对不上、或调用失败都跳过。配置走 `<DSH_HOME>/ide-context.json`（不用 `ctx.settings.register`，DSH 0.2.x 没有） | 否（Host 侧工具） | 是 |
| `dsh-ime-compat` | 0.1.0 | 中文输入法兼容（纯 Client）：在原生 `/` 能触发的位置（行首、空白后、标点后）输入「、」同样打开原生命令面板；真实草稿未选中前保持「、」，选中命令后由原生流程替换为 `/…`（输入类命令 chip、技能引用）或按原生 `/` 消费（执行 / 弹窗类），Esc / 继续输入则保留「、」。包装 `inputTriggers` 会话控制器的 `track()`，只改送给检测器的等长影子草稿；卸载还原原型 | 是 | 是 |

### IDE 侧插件（JetBrains，不是 DSH 包）

| 目录 | 版本 | 一句话 | 构建 / 验证 |
|---|---|---|---|
| `dsh-ide-context/ide-mcp-tools` | 0.2.0 | 给 IDE 内置 MCP Server 补工具：`ide_get_editor_state`（活动文件 / 光标 1-based 行列 / 选区 / 选中文本 + 变化 `signature`）、`ide_list_open_files`。无 UI、无 action，靠 `mcpServer.mcpToolset` 扩展点懒加载；`plugin.xml` 显式声明 `com.intellij.modules.platform` + `com.intellij.mcpServer` | JDK 21 + Kotlin 2.4 + IntelliJ Platform Gradle Plugin 2.x，`gradle buildPlugin` 出 zip；Plugin Verifier 1.411 对 Rider 2026.2.1 判 `Compatible` |

> **打包前先 bump 版本号**：改 `dsh-ide-context/ide-mcp-tools/gradle.properties` 的 `pluginVersion`（产物名与 `plugin.xml` 的
> `<version>` 都取自它），并同步本表。装进 IDE 时旧版本 jar 要先从 `plugins/ide-mcp-tools/lib/` 移走，
> 否则同一个插件 ID 出现两份 jar 会加载失败。


## 仓库结构

```
├── README.md                   # 使用文档（面向使用者）
├── AGENTS.md                   # 本文件（面向开发者 / AI 代理）
├── Docs/                       # 知识库（索引见 Docs/README.md）
│   ├── README.md               # 知识库索引
│   ├── Install.md              # 安装 / 卸载 / 本地联调
│   ├── Settings.md             # 插件配置持久化（settings）读写指南
│   ├── 参考.md                  # 官方文档与生态链接
│   ├── context-optimize/       # 上下文优化：生态调研 / 官方机制 / 设计 / v0.2 落地记录
│   ├── codex-import/           # Codex 会话导入系列调研（尚未实现）
│   ├── remote-access/          # 远程访问调研
│   └── plugin-market-installed/ # 官方发现页 / 市场插件调研
├── package.json                # 仓库元信息（private，勿发布）
└── dsh-*/                      # 每个插件包，目录即包结构
    ├── package.json            # 含 dsh.bundle.patch 声明
    ├── cordis.patch.yml        # 挂载行声明（insert）
    ├── index.js                # Host 半侧（ESM）
    ├── client.js               # Client 半侧（可选）
    ├── dsh.plugin.json         # DSH 插件清单（可选）
    ├── scripts/                # 辅助脚本（可选，如 dsh-context-optimize 的哨兵脚本）
    ├── test/                   # node --test 测试（可选）
    └── README.md / README_EN.md # 插件文档（中 / 英，必须双份）

dsh-ide-context/                # 特例：DSH 插件 + 配套的 IDE 侧 JetBrains 插件放同一个包
├── index.js                    # DSH Host 半侧（注入 IDE 上下文）
├── package.json / cordis.patch.yml
└── ide-mcp-tools/              # IDE 侧 JetBrains 插件（Kotlin + Gradle，不是 DSH 包）
    ├── build.gradle.kts        # 平台用本机 IDE（gradle.properties 的 platformLocalPath）
    ├── src/main/kotlin/...     # McpToolset 实现（加工具 = 加 @McpTool 方法）
    ├── src/main/resources/META-INF/plugin.xml
    └── README.md / README_EN.md
```

## 插件包（bundle）契约

新增插件必须满足：

1. **`package.json`**：
   - `"type": "module"`、`"main": "index.js"`、`"license": "LicenseRef-MITNC-1.0"`、`"version"`
   - `dsh.bundle.patch` 指向 `./cordis.patch.yml`
   - 有浏览器 UI 时：`dsh.client = { inject: ["slots"], platform: "web" }`，
     `exports` 里加 `"./client": "./client.js"`
   - 有测试时：`scripts.test = "node --test \"test/*.test.mjs\""`（或 `node --test`）
2. **`cordis.patch.yml`**：声明挂载行，例如：

   ```yaml
   - insert:
       - id: mcp-compat        # 组合树里的行 key（短名，勿与包名重复堆砌）
         name: dsh-mcp-compat   # 包名，其 main 即 Host 半侧
   ```

   **只 insert 自己一行**，绝不 patch / 修改别人的行。
3. **`index.js`（Host 半侧）**：`export const name` + `export const inject`（硬依赖服务）
   + `export function apply(ctx)`。可选服务用 `ctx.get('serviceName')` 读并处理 undefined。
   `apply` 可以是 async（需要在 `ctx.settings.register` 前 `await ctx.loader.import(...)` 时）。
4. **生命周期**：所有副作用（timer / watcher / 路由 / 监听）必须可逆——
   用 `ctx.effect(() => { ...; return disposer })` 或 `ctx.on()` 的返回 off 函数，
   `ctx.webServer.register` 卸载时自动清理。
5. **README 双份（必须）**：每个插件包必须带 `README.md`（中文）和 `README_EN.md`（英文）。
   - 语言规则：中文界面显示 `README.md`；英文界面优先 `README_EN.md`（缺失回退 `README.md`）。
   - 内容至少覆盖：用途 / 安装 / 使用 / 工作原理 / License。
   - 安装段统一给出 GitHub 直装命令
     （`dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-xxx"`）。
   - README 是用户（以及插件市场 / 管理器类界面）了解该插件的唯一入口，
     新增插件缺 README 视为不完整。

## 常用命令

```powershell
# 安装 / 卸载（可换包名：dsh-mcp-compat、dsh-version-control、dsh-recent-tps、dsh-context-optimize、dsh-ide-context、dsh-ime-compat）
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-mcp-compat"
dsh plugin --profile web remove dsh-mcp-compat

# 测试（在插件目录内；无 scripts.test 的插件直接用 node --test）
cd dsh-context-optimize
npm test                    # = node --test "test/*.test.mjs"
npm run check               # = check:preset + check:compaction 两个升级哨兵，见下

# 仓库级批量跑测试
Get-ChildItem -Directory -Filter 'dsh-*' | ForEach-Object { Push-Location $_; npm test --if-present; Pop-Location }
```

> `github:...#path:/dsh-xxx` 是 pnpm 的 git 依赖子目录语法：无需克隆仓库，直接以
> GitHub 上的 `dsh-xxx/` 子目录为包安装。

验证流程：安装 → **重启 DSH Web** → 观察插件是否出现 / 生效。
`dsh plugin` 底层 = pnpm 装到 `~/.dsh/profiles/<profile>/` + 自动写入挂载清单。

**面向 DSH 版本升级的哨兵**（升级后先跑它们，先失败而不是让插件静默失效）：

- `dsh-context-optimize/scripts/check-preset.mjs`（`npm run check:preset`）：解析 preset 的插件名并与官方
  `ptc.patch.yml` 对照行 id、`tool-cua.exposedTool` 与 profileContext 条件行；
- `dsh-context-optimize/scripts/check-compaction.mjs`（`npm run check:compaction`）：用当前安装的真实官方
  `BasicCompactionEngine` 实例化插件配置，核对官方接受的键与 `retainTail` 语义，并在典型上下文窗口上
  核对压力阈值与摘要输出空间规则；

## 代码约定

- 插件代码**纯 ESM**，不用 TypeScript / JSX / 打包器（Host / Client 均不经过转译）。
- Client 的 React 代码用 `React.createElement(...)`，不写 JSX。
- 不把 Services / Events / Slots 等运行时对象 `JSON.stringify` 或整体拷贝，
  只读任务需要的叶子字段。
- 日志用 `console.log('[<plugin>]', ...)` 前缀。
- **引入三方库（vendored 相对路径）**：bundle 顶层裸 import 会按源目录解析失败
  （历史教训）；Client 的 `require()` 只能解析已注册模块表。因此把库的 ESM 构建
  放进插件包 `vendor/` 目录（保留原许可证头），Host 侧 `import ... from './vendor/xxx.js'`
  相对引入。当前仓库暂无 `vendor/` 实例，需要时按此做。渲染外来内容（如 README、
  Markdown）前必须做 XSS 消毒（剥 script / iframe / `on*` 等）。
- **语言（locale）规范**：Client 的多语言显示跟随 DSH 当前语言。
  - 服务：`ctx.locale`（`inject: ["locale"]`）；`locale.getLocale().active` 取值
    `'zh' | 'en'`（服务缺失时默认中文）。
  - 语言切换：用 `locale.subscribe(fn)` 订阅（返回退订函数），切换后重取数据 / 重渲染。
  - 实例：`dsh-version-control`、`dsh-mcp-compat`、`dsh-recent-tps` 的 Client 都注入 `locale` 并提供中英文案。
- **主题（theme）规范**：配色用 `--dsw-alias-*` 变量。注意 **`Theme.listTokens`
  只列出核心可覆盖子集**，完整别名层在主题包的 `styles/design-platform.css`
  （`label-tertiary` / `label-dimmed` / `bg-layer-3` / `bg-module-platform` /
  `interactive-bg-hover` 等都在，浅 / 深两套都有）；不确定时以**官方编译 CSS 已用
  的变量**为准（例如官方插件卡片的 `bg-layer-3` + `border-l2` + 12px 圆角）。
  - 深色模式切换机制：`body[data-ds-dark-theme]` 属性（官方，由主题呈现器按
    colorScheme 切换，绝不用主题 id）。用 `body[data-ds-dark-theme] .my-cls { ... }`
    覆盖，纯 CSS 自适应，无需 JS 检测。
  - 硬编码中性色用半透明配对：浅色 `rgba(0,0,0,x)`、深色 `rgba(255,255,255,x)`。
  - 需要 JS 判断主题时：`ctx.theme.getTheme().active.colorScheme`（`'light'|'dark'`），
    或订阅 `theme/change` 事件。
- **插件设置（`plugins.bundle.config`）规范**：见 [Docs/Settings.md](Docs/Settings.md)；
  现成实现参考 `dsh-version-control`（单字段型）与 `dsh-mcp-compat`（多字段型）。
  旧槽位 `settings.plugin.item` 已不存在，别再用；官方 0.4 的 `settings` 服务也没有 `register()`，
  配置请用插件自己的 JSON 文件持久化。
- **测试**：新增或修改插件逻辑时尽量补 `test/*.test.mjs`（`node --test`，
  用 `test/fake-dom.mjs` 这类假 DOM 隔离 Client 逻辑），提交前跑一遍。

## 分发方式

- 只通过 **GitHub** 分发，**不发布 npm**：使用者无需克隆仓库，用 pnpm 的 git 子目录
  语法 `github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-xxx` 一行直装
  （`dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-xxx"`）。
- 新增插件必须保证目录结构即包结构（`package.json` 位于 `dsh-xxx/` 根，且已提交到
  GitHub `main` 分支），GitHub 直装命令才能开箱即用。
- 根 `package.json` 是 `"private": true`，禁止 publish。

## 文档维护

- **新增插件**时同步更新：根 [README.md](README.md) 插件一览、[Docs/Install.md](Docs/Install.md)
  安装 / 卸载表、本文件「当前插件」表、[Docs/README.md](Docs/README.md) 索引。
- **删除插件**时同样四处同步，把条目**直接删掉**即可：不留下线清单、不留指向已删目录的死链。
- **暂停维护**的插件保留全部条目，只在状态列 / 本文件里标「维护中」（只修 bug、不接新需求）。
- 调研 / 设计类长文档放 `Docs/<主题>/`（如 `context-optimize/`、`codex-import/`），
  按「需求 → 调研 → 设计」命名，同组文档之间的相对链接保持可用。
- 这类文档是**带日期的快照**（含当时的实测数据与版本号），不随代码演进回改；
  需要更新结论时新增文档，别改历史记录。

## Git 约定

- **提交节奏**：普通一两行的小修改**不要频繁 commit and push**，留在工作区等用户
  自己说明要提交时再提交；只有大量修改（一次涉及多个文件 / 较大改动）才需要
  完成后立即 commit and push。
- **提交日志一律使用中文**：标题与正文都用中文描述（技术名词 / 命令可保留英文）。
- 分支 `main`；换行符由 `.gitattributes` 统一（仓库存 LF）。
- 本仓库 `.git/config` 里有 github.com 专用的 NAS 代理
  （`http.https://github.com/.proxy`），**只写仓库级，不要动全局 git 配置**。
- 不提交 `node_modules/`、`.dsh/`、日志等（见 `.gitignore`）。
