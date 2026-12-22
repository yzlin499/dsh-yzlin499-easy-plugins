# IDE MCP Tools

A tiny plugin that contributes extra tools to the IDE's built-in **MCP Server** (`com.intellij.mcpServer`), exposing the current editor state to any MCP client (Claude Code, Codex, DeepSeek Harness, ...).

The built-in MCP server can open and read files and run terminals, but it cannot report the **caret position or the selected text**. This plugin adds exactly those.

> No UI, no menu, no tool window, no settings page. It is discovered through the `mcpServer.mcpToolset` extension point and only does work when a client calls a tool.

## Tools

| Tool | What it does |
|---|---|
| `ide_get_editor_state` | Active file, caret (1-based line/column), selection range, selected text (truncatable), dirty flag, project name/path, plus a stable `signature` |
| `ide_list_open_files` | Open editors plus the active file, as absolute and project-relative paths |

### `ide_get_editor_state` response

```json
{
  "ok": true,
  "ide": "JetBrains 2026.2.1",
  "timestamp": "2026-12-01T12:50:00Z",
  "signature": "9f3c1a77b2e04d18",
  "project": { "name": "YunLiu", "path": "I:\\Jx3YL\\Product\\Client\\YunLiu" },
  "file": { "path": "I:\\...\\Source\\Demo.cs", "projectRelativePath": "Source/Demo.cs", "name": "Demo.cs", "dirty": false },
  "caret": { "line": 13, "column": 5, "offset": 523 },
  "selection": { "present": true, "startLine": 10, "endLine": 12, "startColumn": 3, "endColumn": 9, "chars": 128, "truncated": false, "text": "…" },
  "openEditors": 4
}
```

`signature` is derived from IDE version, project, file path, caret offset, selection offsets, dirty flag and selected text.
**If the file, caret and selection did not change, the signature does not change** — a client may call the tool before every turn and inject context only when the signature differs.

Parameters (both optional):

- `includeSelectionText` (default `true`) — include the selected text
- `maxSelectionChars` (default `4000`) — character budget; over-budget text sets `truncated: true`

## Install

### From a build artifact

1. Get `ide-mcp-tools-<version>.zip`
2. In the IDE: `Settings | Plugins | ⚙ | Install Plugin from Disk…` → pick the zip → restart
3. Make sure the **MCP Server** plugin is enabled (`Settings | Tools | MCP Server`); `ide_get_editor_state` shows up in the client's tool list

### From source

```powershell
# JDK 21 + Gradle 8.13+; the platform is taken from a local IDE installation
# point platformLocalPath in gradle.properties at your IDE
gradle -p . buildPlugin
# output: build/distributions/ide-mcp-tools-<version>.zip
```

The first build downloads the IntelliJ Platform Gradle Plugin and the Kotlin plugin (tens of MB); later builds hit the cache.

## Adding more MCP tools

The plugin is intentionally not tied to editor state: tools are grouped by domain, one toolset class per domain.

1. Add a class under `src/main/kotlin/com/yzlin499/idemcp/`: `class MyTools : McpToolset`
2. Write `suspend fun xxx_yyy(...)` methods annotated with `@McpTool` + `@McpDescription`
3. Optional parameters need a Kotlin default value, otherwise the framework treats them as required
4. Register it in `plugin.xml`: `<mcpServer.mcpToolset implementation="com.yzlin499.idemcp.MyTools"/>`
5. Run `buildPlugin` again

Naming: use a short snake_case prefix (the editor tools use `ide_`) to avoid colliding with built-ins such as `read_file` or `open_file_in_editor`.

## Compatibility

- Target: Rider 2026.2 (build 262); `since-build=262.9437` with **no `until-build`**, so newer IDE builds are not blocked (rebuild and re-verify after major upgrades).
- Depends only on the bundled `com.intellij.mcpServer` plugin.
- The same code works in IntelliJ IDEA / WebStorm / other JetBrains IDEs — just change `platformLocalPath` and rebuild.

## License

[MITNC-1.0](../../LICENSE)
