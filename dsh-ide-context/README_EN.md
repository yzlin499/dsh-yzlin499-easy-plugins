# dsh-ide-context

Every time you send a message, this plugin attaches **the IDE's current editor state** — active file, caret position, selection range, selected code — to that turn. No copy-paste.

It injects only when **both** conditions hold: the current workspace exposes the IDE's `execute_tool` router, and **that call succeeds**. No IDE plugin, no MCP config, IDE closed, no active editor — it stays silent.

## Why

"What am I looking at right now" is exactly what the official MCP server cannot answer: it can read and open files, but it has **no caret and no selection**. So a channel into the IDE is needed:

- [ide-mcp-tools](./ide-mcp-tools/README_EN.md) (the JetBrains plugin in this repo) adds `ide_get_editor_state` to the IDE's built-in MCP Server;
- in **router mode** (`VIA_ROUTER`) the IDE MCP Server dispatches every tool through `execute_tool`;
- this plugin calls that router on **every user message**, then decides whether the state is worth injecting.

## Install

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ide-context"
```

Restart DSH Web afterwards. Uninstall: `dsh plugin --profile web remove dsh-ide-context`.

Prerequisites:

1. The IDE has `ide-mcp-tools` (or any plugin exposing the `execute_tool` router plus `ide_get_editor_state`);
2. The IDE MCP Server is enabled and the current project has an MCP config (e.g. `.mcp.json`), so DSH's `dsh-mcp-compat` mounts `mcp__<server>__execute_tool`.

## Behaviour

| When | What happens |
|---|---|
| Every **user** message (steer included) | Look for a visible `*__execute_tool` tool; none → do nothing |
| Found | Call `ide_get_editor_state --includeSelectionText … --maxSelectionChars …` through the router, with the session workspace `cwd` as the project path |
| Call fails / times out / no active editor | No injection |
| Call succeeds | Compare the returned `signature` with the last injected one: equal → no injection; different → append one context message |

The injected message has `source.kind = 'ide-context'` and `form = 'snapshot'` (the same mechanism as the official time-context plugin), so it rides the current request and stays in history as a snapshot.

The injected content is a single line:

```
用户此刻在 IDE 状态:Source/JXHan/Private/Components/BeHitFeedbackComponent.cpp:621:2
```

With a selection it carries the range:

```
用户此刻在 IDE 状态:Source/Demo.cs:621:2-630:7
```

No project name/path and no selected text — just file + position; the model reads the file when it needs more.

## Configuration

Config file: `<DSH_HOME>/ide-context.json` (default `~/.dsh/ide-context.json`); reload the plugin after editing.
It does **not** use `ctx.settings` — DSH 0.2.x exposes no `register` there (only describe/update/replace/mutate), so this follows `dsh-win-notify` / `dsh-mcp-compat` and stores a plain JSON file.

```json
{
  "enabled": true,
  "timeoutMs": 3000,
  "toolCommand": "ide_get_editor_state"
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `timeoutMs` | `3000` | Per-call timeout; a timeout counts as failure (no injection) |
| `toolCommand` | `ide_get_editor_state` | Tool name inside the router command |

Bad fields fall back to their defaults one by one; a missing file means defaults.

## How it works

- Hook: `agent/pre-step`. It awaits `next()` for the official decision, then optionally appends one message.
- "Once per user message": `payload.messages` is exactly the user messages this step claimed from the inbox; if it holds nothing but this plugin's own snapshots (later steps of the same turn, pure tool continuations) the hook returns immediately — and steer messages are still recognised.
- Workspace gating: tool visibility comes from `ctx.tools.getAll(agent)` (the agent *is* the scope key; the old `definitions` method is gone since DSH 0.3.0), with **no global fallback**; `dsh-mcp-compat` restricts MCP tools per workspace, so other projects never see `execute_tool` and never call the IDE.
- Project matching: the session workspace `cwd` is passed as the router's `rootFolder`, and the returned `project.path` is compared against it (backslashes, case and trailing slashes normalised). A mismatch means no injection — when the IDE has another project open, nothing is sent.
- No tool-call log: it calls `definition.execute(args, exec)` directly (an MCP tool's execute is just one `client.callTool`), **bypassing** the `ctx.tools.execute` pipeline — so no `tool/call` + `tool/result` in the session and no approval prompts.
- Everything degrades: any exception is logged and the turn proceeds without injection.

## Known limits

- Dedup state is in memory: after a plugin reload / DSH restart the first user message injects once, then signature dedup resumes. That is intentional — the model does need one fresh reading after a restart.
- Only injects when there is an active text editor; images and settings pages are skipped.
- The router's project-path parameter name is read from its own schema (`rootFolder` in Rider, `projectPath` in vanilla IDEs), never hardcoded.
- When the MCP connection itself is broken (e.g. a stale streamable-http session after an IDE restart) the call fails and **nothing is injected** — reconnect MCP (`mcp_reconnect` or reload `dsh-mcp-compat`).

## License

[MITNC-1.0](../LICENSE)
