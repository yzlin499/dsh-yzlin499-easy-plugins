# IDE MCP Tools

给 **IDE 内置 MCP Server**（`com.intellij.mcpServer`）补工具的小插件：把「当前编辑器状态」暴露给任何 MCP 客户端（Claude Code、Codex、DeepSeek Harness……）。

内置 MCP 已经能打开文件、读文件、跑终端，但**拿不到光标行号和选中文本**。这个插件补的就是这两样。

> 没有界面、没有菜单、没有工具窗、没有设置页。插件只通过 `mcpServer.mcpToolset` 扩展点被 MCP 服务器发现，等客户端调工具时才干活。

## 工具

| 工具 | 作用 |
|---|---|
| `ide_get_editor_state` | 活动文件、光标 1-based 行列、选区起止行列、选中文本（可截断）、是否未保存、项目名/路径，外加一个稳定的 `signature` |
| `ide_list_open_files` | 打开的文件列表 + 当前活动文件；同时给绝对路径与项目相对路径 |

### `ide_get_editor_state` 返回示例

```json
{
  "ok": true,
  "ide": "JetBrains 2026.2.1",
  "timestamp": "2026-12-01T12:50:00Z",
  "signature": "9f3c1a77b2e04d18",
  "project": { "name": "YunLiu", "path": "I:\\Jx3YL\\Product\\Client\\YunLiu" },
  "file": {
    "path": "I:\\...\\Source\\Demo.cs",
    "projectRelativePath": "Source/Demo.cs",
    "name": "Demo.cs",
    "dirty": false
  },
  "caret": { "line": 13, "column": 5, "offset": 523 },
  "selection": {
    "present": true,
    "startLine": 10, "endLine": 12,
    "startColumn": 3, "endColumn": 9,
    "chars": 128, "truncated": false,
    "text": "…"
  },
  "openEditors": 4
}
```

`signature` 只由「IDE 版本 + 项目 + 文件路径 + 光标 offset + 选区 offset + 未保存标记 + 选中文本」决定。
**活动文件、光标、选区都没动，签名就不变** —— 客户端可以每次发送前都调一次，只有签名变了才注入上下文。

参数（都可省略）：

- `includeSelectionText`（默认 `true`）：是否带选中文本
- `maxSelectionChars`（默认 `4000`）：选中文本的字符上限，超出会置 `truncated: true`

## 安装

### 从 Release / 构建产物安装

1. 拿到 `ide-mcp-tools-<version>.zip`
2. IDE：`Settings | Plugins | ⚙ | Install Plugin from Disk…` → 选这个 zip → 重启 IDE
3. 确认 **MCP Server** 插件已启用（`Settings | Tools | MCP Server`），客户端工具列表里就会出现 `ide_get_editor_state`

### 从源码构建

```powershell
# 只需要 JDK 21 + Gradle 8.13+；平台直接用本机安装的 IDE，不额外下载整套平台
# 改 gradle.properties 里的 platformLocalPath 指向你的 IDE
gradle -p . buildPlugin
# 产物：build/distributions/ide-mcp-tools-<version>.zip
```

首次构建会下载 IntelliJ Platform Gradle Plugin 与 Kotlin 插件（几十 MB），之后走缓存。

## 加更多 MCP 工具

插件是刻意做成「不绑死在编辑器状态」的：工具按领域分组，一组一个 toolset 类。

1. 在 `src/main/kotlin/com/yzlin499/idemcp/` 下新建类：`class MyTools : McpToolset`
2. 方法写 `suspend fun xxx_yyy(...)`，加 `@McpTool` + `@McpDescription`（描述写给模型看，越具体越好）
3. 可选参数给 Kotlin 默认值，否则框架会当成必填
4. `plugin.xml` 里加一行 `<mcpServer.mcpToolset implementation="com.yzlin499.idemcp.MyTools"/>`
5. 重新 `buildPlugin`

命名约定：工具名用 `_` 分隔的短前缀（现在的编辑器类工具统一是 `ide_`），避免和内置工具（`read_file`、`open_file_in_editor` 等）撞名。

## 兼容性

- 目标平台：Rider 2026.2（build 262）；`since-build=262.9437`，**没有写 `until-build`**，后续 IDE 版本不会被挡（但升级后建议重新构建验证）。
- 只依赖 `com.intellij.mcpServer` 这一个内置插件，不依赖任何第三方插件。
- 同一套代码在 IDEA / WebStorm / 其他 JetBrains IDE 上也能装（构建时把 `platformLocalPath` 换掉即可）。

## License

[MITNC-1.0](../../LICENSE)
