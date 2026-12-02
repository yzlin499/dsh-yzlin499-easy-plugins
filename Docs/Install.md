# DSH 插件安装 / 卸载

本仓库下的每个插件包（`dsh-*/`）都可用同一套命令安装 / 卸载，安装一次永久生效，重启不丢。

**无需克隆仓库**：pnpm 支持从 GitHub 仓库的子目录直接安装（语法 `#path:/子目录`），
一条命令即从 GitHub 拉取并安装指定插件。

## 可用插件

| 插件 | 用途 | 安装命令 |
|---|---|---|
| `dsh-mcp-compat` | 自动读取 `.mcp.json` / `opencode.json` / `.cursor/mcp.json` / `.codex/config.toml` 等标准 MCP 配置并连接 | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-mcp-compat"` |
| `dsh-version-control` | 官方 `ui-sidebar-right` 侧边栏里的 Git / SVN 版本控制 | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-version-control"` |
| `dsh-ctx-menu` | 右键增强：侧栏行复用官方菜单，正文文件行给自定义动作 | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ctx-menu"` |
| `dsh-win-notify` | Windows 原生吐司通知（权限申请 / 提问 / 运行结束） | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-win-notify"` |
| `dsh-recent-tps` | 会话统计面板加一行「最近 30 秒速度」（官方读数与样式原样保留） | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-recent-tps"` |
| `dsh-ark-quota-guard` | 火山方舟额度守护：撞 429 后挂起，重置时刻 + 10 秒自动续跑 | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ark-quota-guard"` |
| `dsh-trajectory-edit` | 轨迹面板右键：编辑 / 自动清理某条记录（帧级日志手术，备份 + 复读校验 + 回滚） | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-trajectory-edit"` |
| `dsh-context-optimize` | 「上下文优化」会话模式（继承官方 `standard`）：压缩后端换成卡片折叠 + 折叠准入，主 agent 得到 `fold_context` / `ask_folded` / `expand_folded`，侧边栏一页「上下文大纲」 | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-context-optimize"` |
| `dsh-drop-intake` | 拖放探针：抓出从其它 app 拖进 DSH 时浏览器实际交出的全部内容（types / 文件 / 目录 entry / 字符串负载），复制成 JSON | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-drop-intake"` |
| `dsh-xiezuo` | WPS 协作桥接：走 DevTools 协议只读读取会话列表与聊天记录（`xiezuo_chats` / `xiezuo_messages` / `xiezuo_status`） | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-xiezuo"` |
| `dsh-ide-context` | IDE 上下文注入：每次发消息时经 IDE 的 `execute_tool` 路由取编辑器状态，`signature` 变了才注入（需要 IDE 侧装 `ide-mcp-tools` 且当前项目配了 MCP） | `dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ide-context"` |

> 各插件的具体用法见插件自身的 `README.md` / `README_EN.md`，不在这里重复。
> 已下线的插件（工作区自动审批、Everything 文件搜索、插件管理器）见根 [README.md](../README.md)「已下线」。

## 安装

> 命令中的 `web` 是你的 DSH 实例名，按实际情况调整；若 `dsh` 不在 PATH 中，
> 在命令前加 `npx @deepseek-ai/dsh` 前缀。

选择要装的插件，按上表命令执行（一次一个；也见根 README 的整段命令块）：

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ctx-menu"
```

安装完成后**重启 DSH Web**，完成。

## 卸载

```powershell
dsh plugin --profile web remove dsh-mcp-compat
dsh plugin --profile web remove dsh-version-control
dsh plugin --profile web remove dsh-ctx-menu
dsh plugin --profile web remove dsh-win-notify
dsh plugin --profile web remove dsh-recent-tps
dsh plugin --profile web remove dsh-ark-quota-guard
dsh plugin --profile web remove dsh-trajectory-edit
dsh plugin --profile web remove dsh-drop-intake
dsh plugin --profile web remove dsh-xiezuo
dsh plugin --profile web remove dsh-ide-context
```

## IDE 侧插件（JetBrains）

`dsh-ide-context/ide-mcp-tools/` 不是 DSH 插件包，**不能用 `dsh plugin` 安装**——它是跑在 IDE 里的 JetBrains 插件：

```powershell
# 1. 构建（JDK 21；平台直接用本机安装的 IDE，见 gradle.properties 的 platformLocalPath）
gradle -p dsh-ide-context/ide-mcp-tools buildPlugin
#    或：.\dsh-ide-context\ide-mcp-tools\build.ps1

# 2. 安装：IDE 里 Settings | Plugins | ⚙ | Install Plugin from Disk…
#    选 dsh-ide-context\ide-mcp-tools\build\distributions\ide-mcp-tools-<version>.zip，然后重启 IDE

# 3. 确认 Settings | Tools | MCP Server 已启用；MCP 客户端工具列表里出现
#    ide_get_editor_state / ide_list_open_files
```

卸载：`Settings | Plugins` 里搜 `IDE MCP Tools` → Uninstall → 重启。

> 它只依赖内置的 `com.intellij.mcpServer` 与 `com.intellij.modules.platform`，
> 同一份 zip 可装在 Rider / IDEA / WebStorm 等 262+ 的 IDE 上（换 IDE 版本时改
> `gradle.properties` 的 `platformLocalPath` 重新构建即可）。

## 本地联调（改插件代码时）

改完代码要重启 DSH 才能看到效果，但不必每次先 push 到 GitHub。把 profile 里该依赖
换成 pnpm 的 `link:` 协议、指向本地插件目录即可：

```json
// ~/.dsh/profiles/<profile>/package.json
"dsh-ctx-menu": "link:E:/User/WorkPath/dsh-yzlin499-easy-plugins/dsh-ctx-menu"
```

之后重启 DSH 就加载本地最新代码。`link:` 只适合自己调试，对外分发仍用上面的 GitHub 直装命令
（否则别人装到的会是你本地路径的别名）。

## 常见问题

- **GitHub 连不上 / 安装超时**：git 与 pnpm 都需要走代理时，先在当前 PowerShell 设置
  环境变量 `$env:HTTPS_PROXY` / `$env:HTTP_PROXY`，或在本 profile 的 `.npmrc` 里写
  `https-proxy=` 与 `proxy=`，再重试。
- **`Ignored build scripts` 提示**：极少数带构建脚本的依赖会被 pnpm 拦截；按 dsh 提示
  把打印的 key 加入 `~/.dsh/profiles/<profile>/pnpm-workspace.yaml` 的 `allowBuilds`
  段后重跑。（本仓库插件均为纯 JS、无构建脚本，一般不会触发。）
- **装了却没生效**：确认装进了当前正在跑的 profile（`--profile` 别写错），并**重启过**
  DSH Web；`dsh-win-notify` 等插件还依赖 PowerShell，首次弹通知失败时看 Host 日志里的
  `[win-notify]` 前缀。

## 原理（可选看）

`dsh plugin` = pnpm 安装到 `~/.dsh/profiles/<profile>/` + 检测到 `dsh.bundle` 声明后
**自动写入挂载清单**（`dsh.profile.bundles`），DSH 启动即自动加载，无需改任何配置。
`github:...#path:/<目录>` 是 pnpm 的 git 依赖子目录语法：不克隆整仓到本地工作区，
只取其中指定子目录作为包安装。
