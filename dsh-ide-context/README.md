# dsh-ide-context

每次你发消息时，把 **IDE 里此刻的编辑器状态**（活动文件、光标行号、选区范围、选中的代码）自动带进这一轮请求——不用复制粘贴。

只在两种条件同时满足时才注入：**当前工作区的工具里有 IDE 的 `execute_tool` 路由工具**，且**这次调用成功**。没装 IDE 插件、没配 MCP、IDE 没开、没有活动编辑器——都安静跳过。

## 它解决什么

「让 agent 知道我在看哪段代码」这件事，官方 MCP 拿不到：MCP 能读文件、能开文件，但**没有光标和选区**。所以需要一个连到 IDE 的通道：

- [ide-mcp-tools](./ide-mcp-tools/README.md)（本仓库的 JetBrains 插件）给 IDE 内置 MCP Server 补了 `ide_get_editor_state`；
- IDE 的 MCP Server 在**路由模式**（`VIA_ROUTER`）下用 `execute_tool` 统一派发这些工具；
- 本插件在**每次用户消息**时调用这条路由，拿到状态并决定要不要注入。

## 安装

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ide-context"
```

装完**重启 DSH Web**。卸载：`dsh plugin --profile web remove dsh-ide-context`。

前置条件：

1. IDE 里装了 `ide-mcp-tools`（或任何提供 `execute_tool` 路由 + `ide_get_editor_state` 工具的插件）；
2. 该 IDE 的 MCP Server 已启用，且当前项目配了 MCP（例如 `.mcp.json`）——这样 DSH 的 `dsh-mcp-compat` 才会挂载出 `mcp__<server>__execute_tool`。

## 行为

| 时机 | 动作 |
|---|---|
| 每次**用户**发消息（含 steer） | 按候选名查当前 agent 的注册表里有没有可见的 `*__execute_tool`（native / PTC 会话模式通用）；没有 → 什么都不做 |
| 有 | 用 `execute_tool` 调 `ide_get_editor_state --includeSelectionText … --maxSelectionChars …`，项目路径取会话工作区的 `cwd` |
| 调用失败/超时/无活动编辑器 | 不注入 |
| 成功 | 拿返回 JSON 里的 `signature` 和**上次注入的**比：相同 → 不注入；不同 → 追加一条上下文消息 |

注入的是一条 `source.kind = 'ide-context'`、`form = 'snapshot'` 的 user 消息（和官方 time-context 插件同一套机制），所以它随本轮请求进入模型，也作为快照留在会话历史里。

注入内容就一行：

```
用户此刻在 IDE 状态:Source/JXHan/Private/Components/BeHitFeedbackComponent.cpp:621:2
```

有选区时给起止行列：

```
用户此刻在 IDE 状态:Source/Demo.cs:621:2-630:7
```

项目名/路径、选中文本都不带——只给「文件 + 位置」，模型自己按需读文件。

## 配置

配置文件：`<DSH_HOME>/ide-context.json`（默认 `~/.dsh/ide-context.json`），改完重载插件生效。
**不用** `ctx.settings`——DSH 0.2.x 的 settings 服务没有 `register`（只有 describe/update/replace/mutate），
与 `dsh-mcp-compat` 一样直接落 JSON 文件。

```json
{
  "enabled": true,
  "timeoutMs": 3000,
  "toolCommand": "ide_get_editor_state"
}
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `timeoutMs` | `3000` | 单次路由调用超时；超时按失败处理（不注入） |
| `toolCommand` | `ide_get_editor_state` | 路由命令里的工具名 |

坏字段逐项回退默认值；文件不存在就用默认值。

## 工作原理（实现要点）

- 钩子：`agent/pre-step`。先 `await next()` 拿官方决策，再决定要不要往 `messages` 追加一条。
- 「每次用户消息只跑一次」：pre-step 的 `payload.messages` 就是**本步从 inbox 认领的用户消息**；里面没有非本插件产出的消息（同一轮的后续 step、纯工具续跑）就直接跳过，steer 消息同样能被识别。
- 「与工具根无关地发现路由工具」：DSH 0.4.1 默认的 PTC 会话模式下，`ctx.tools.getAll(agent)` 只返回 `run_code`，真正的工具是 program bindings。插件改为按候选名调用 `ctx.tools.getRegistration(name, agent)` 查注册表——它与工具根无关（native / PTC 都有效），且尊重 agent 作用域的 `restrict`。候选名是 `execute_tool` 与 `mcp__<server>__execute_tool`；server 名来自官方 `mcpManager.list()` 以及会话工作区（cwd 及其上级目录）项目级 MCP 配置（`.mcp.json`、`opencode.json(c)`、`.cursor/mcp.json`、`.codex/config.toml`，即 `dsh-mcp-compat` 挂载服务器的来源）。配置只用于生成候选名，**可见性完全由 `getRegistration` 判定**：`dsh-mcp-compat` 对非本工作区的 MCP 工具做了 `restrict`，被挡掉或不存在的名字查不到，别的项目也就不会调 IDE。
- 「项目匹配」：调用时把会话工作区 `cwd` 当 `rootFolder` 传给路由；**回来后再比一次** IDE 报的 `project.path` 与 `cwd`（归一化反斜杠/大小写/尾斜杠），对不上就不注入。IDE 开着别的项目时宁可不发。
- 「不发工具调用日志」：直接调 `definition.execute(args, exec)`（MCP 工具的 execute 就是一次 `client.callTool`），**不进** `ctx.tools.execute` 的流水线——不会在会话里留下 `tool/call` + `tool/result`，也不会触发审批弹窗。
- 失败全部降级：任何异常只记日志、本轮不注入，绝不打断用户这一轮。

## 已知限制

- 去重状态只存在内存里：**重载插件 / 重启 DSH 后第一次用户消息会注入一次**（之后按 signature 去重）。这是有意的：重启后模型确实需要重新知道一次编辑器状态。
- 只在「有活动文本编辑器」时注入；打开的是图片/设置页时跳过。
- 路由工具的入参名是从它自己的 schema 里读的（Rider 是 `rootFolder`，原生 IDE 是 `projectPath`），不写死。
- MCP 连接本身失效时（例如 IDE 重启后 streamable-http 会话过期）调用会失败，此时**不注入**——需要重连 MCP（`mcp_reconnect` 或重载 `dsh-mcp-compat`）。
- 候选 server 名只覆盖官方 `mcpManager` 里的服务器和工作区项目级配置文件里能读到的服务器；如果某个路由工具是通过其它非标准方式注册的、名字又不在这两类来源里，则不会被发现（不会误调用，只是静默跳过）。

## License

[MITNC-1.0](../LICENSE)
