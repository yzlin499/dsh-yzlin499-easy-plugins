# dsh-mcp-compat

DSH plugin: **standard MCP config compatibility (project level)**. Automatically
reads the MCP config files mainstream agents keep in a **workspace root** and mounts
every MCP server as an `@deepseek-ai/dsh-mcp-client` instance; tools appear as
`mcp__<name>__*` and are visible only to sessions whose `cwd` belongs to that workspace.

## Install

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-mcp-compat"
```

Restart DSH Web to activate.

## Supported config sources (project level only)

- `.mcp.json` — Claude Code / Codex / Cursor convention (`mcpServers`; stdio / Streamable HTTP)
- `opencode.json` / `opencode.jsonc` — opencode convention (`mcp` key, command array / url / enabled)
- `.cursor/mcp.json` — Cursor convention (same `mcpServers`)
- `.codex/config.toml` — Codex convention (`[mcp_servers.<name>]`; `enabled = false` is skipped)

### Division of labour with the official connector

| Where the config lives | Owner | How to use it |
|---|---|---|
| Workspace root (`.mcp.json` / `opencode.json` / `.cursor/mcp.json` / `.codex/config.toml`) | **This plugin** | Drop the file in; it mounts automatically, scoped per workspace |
| User level (`~/.codex/config.toml`, `~/.claude.json`, `~/.cursor/mcp.json`, `~/.config/opencode/opencode.json`, `~/.mcp.json`) | **The official Connectors page** (Plugins → Connectors → Add / Import MCP server) | Official writes the server as a profile row, available globally; this plugin no longer scans the home directory |

The official Connectors page adds / edits / tests / enables and disables any stdio or
Streamable HTTP server, and imports once from Codex's user config and Claude Code's
`~/.claude.json` (user + local scope). Mounting both would fight over the same
`serverName`, so this plugin stays project-level.

The home directory is never scanned as a project root, even when DSH registers it as a
workspace (`~/.codex/config.toml` and friends *are* the user-level config). When a
project entry shares a name with an official profile row, **the global official mount
wins** and this plugin skips the entry with one log line.

A server name that appears in several workspaces is mounted only once (the first scan
wins: the official `dsh-mcp-client` requires `serverName` to be unique inside one
registration scope).

## Usage

Drop any of the config files above into a workspace root and it takes effect
automatically — no DSH configuration needed. Project-level MCP tools are visible only
to agents whose `cwd` belongs to that workspace (the root itself **and any
subdirectory** count as belonging, so a session opened in a subdirectory keeps its own
tools). Project stdio servers start with the workspace root as their working directory.

### Project servers are mounted only for the ACTIVE workspace

A mounted server is **global**: it shows up in the MCP server / resource list that every
session sees (denying its tools is not enough) and it spawns an extra stdio process for a
project you are not even working in. So:

- "Active workspace" = workspaces with a live agent (a session `cwd` is attributed to the
  longest registered root containing it) ∪ the workspace of the most recent session.
- Only active workspaces' project-level servers are **mounted**; project servers of other
  workspaces are neither mounted nor registered, so they never appear in another
  project's session (e.g. `riderMcp` belongs to YunLiu and is absent — tools included —
  from a YZLWork session).
- On a cold start with no session yet, nothing is mounted; opening or
  creating a session mounts that workspace's project servers within 500ms (usable from
  the next model step).
- If sessions from **two different workspaces are in use at the same time**, both sides'
  project servers are mounted (the limit of a globally-mounted tool registry); the scope
  restriction below then keeps the tools from being callable across workspaces.

### Scope restrictions are maintained incrementally — no cross-workspace bleed

Scoping is a per-agent `tools.restrict({ deny })` layer listing the project-level tool
names that belong to **other** workspaces. Rules:

- A rescan never lifts every restriction first and re-applies it at the end. The old
  implementation did exactly that: for the duration of a rescan every project-level tool
  was visible to every running session (cross-workspace bleed), and if the rescan was
  aborted half-way (a newer rescan bumped the generation counter) the restrictions stayed
  lifted until the next successful rescan.
- Each agent now remembers the deny signature of its active layer; only a changed
  signature triggers a rebuild, and the new layer is installed **before** the old one is
  disposed — the surface only ever gets stricter. Layers are released when the agent
  dies.
- When a reconnected server publishes a new tool set, the 15s watchdog notices the
  changed project-tool name set and re-syncs the restrictions, so freshly appeared tools
  cannot bypass scoping.
- An unknown `cwd` (agent not bound to a session yet) is handled conservatively: all
  project-level tools are denied.

### PTC session mode (`run_code`) compatibility

Since DSH 0.4.1 a session may default to PTC mode (the `ptc` preset, where tools are called from
`run_code` programs). A PTC root's `tools.getAll(agent)` returns only the `run_code` entry;
registered MCP / plugin tools no longer show up in that root listing (a native root still lists
them as before). This plugin adapts to both:

- scope restrictions, default-off, per-workspace disable / enable, and session injection keep the
  semantics above: `tools.restrict({ deny })` also applies to PTC program bindings (a denied tool
  is missing from the SDK declarations and a program call fails); `run_code` is reserved and is
  never passed to `restrict`.
- "is this tool visible to the agent / should this MCP server be hidden from the system prompt"
  now uses the root-independent `tools.getRegistration(name, agent)` (it honours `restrict` too).
  Candidate names come from the unscoped global registry, persisted lists (default-off /
  workspace disable-enable / session injection), and the binding names in the PTC `tools:sdk`
  prompt section; an enabled server with at least one visible tool is **not** hidden.
- the panel / settings card enumerate the agent's visible tools the same way, so MCP and
  plugin-added system tools stay manageable; `run_code` is never listed as a plugin tool /
  default-off entry.
- native sessions (`standard` / custom native roots) keep the old code path unchanged.

Known PTC limitations:

- a PTC root cannot enumerate registrations directly, so candidate names accumulate from what was
  seen: right after servers mount and before any prompt assembly, the panel may briefly miss
  third-party plugin tools registered in the **preset scope** (the first assembly captures
  `tools:sdk` and fills them in); MCP tools come from the unscoped global registry and are not
  affected;
- if a deployment also replaces the **unscoped** default root with PTC (the official desktop
  0.4.1 `dsh-base` still mounts the native root), restrictions and panels rely on the seen
  candidate catalog only, and the right-sidebar "Call" mode cannot execute `mcp__*` tools via
  `ctx.tools.execute` because the root has no directly callable entries.

### Per-workspace tool gating: right-click a workspace → "MCP tools…"

The panel manages **every tool visible in that workspace** — **including the user-level
servers mounted by the official Connectors page** (switched-off / disconnected servers are
listed too, so their tools can be preset to off) — in two kinds of groups:

- **MCP server groups**, keyed by the `mcp__<server>__` prefix — **regardless of who mounted
  the server**. Large servers mounted by the system itself (e.g. `rea`, with a hundred-odd
  tools) show up here too and can be switched off as a group (the `system` badge marks servers
  this plugin did not mount).
- **Plugin tools**: non-MCP tools added by plugins (they have no server layer). **DSH's own
  built-ins (`read` / `write` / `pwsh` / `todo_write`, …) are never listed** — they are always
  enabled and neither the panel nor the settings page offers to switch them off.

The entry lives in the sidebar workspace row's context / ellipsis menu (the official
`workspace` target, order 200, between "Rename" and "Delete workspace"):

1. Right-click a workspace → **MCP tools…**;
2. the panel lists the tools **visible** in that workspace, grouped by server or the plugin
   group, with a `project` / `system` badge, an `offline` marker, and per-group
   "Enable all" / "Disable all";
3. unchecking a tool means **the model cannot see it and cannot execute it in this
   workspace** (the visible set and the execution refusal read the same state, so it
   cannot be side-stepped);
4. saving is **immediate** — no restart, no reconnect, no new session.

Disabling a tool in one workspace only affects that workspace: **project-level** servers
are only visible in their own workspace; **system-mounted** MCP servers (mounted by the
official Connectors page, other plugins, or a preset — `rea`, for example) are visible
across the whole profile; **plugin tools** are preset-scoped registrations, gated per
workspace. Attribution uses the workspace root containing the session `cwd` (the root
itself and any subdirectory both match), so sessions opened in a subdirectory are covered
too.

Workspace roots follow the DSH version: since `0.4.0-alpha.1` the workspace storage domain is
v3 and `Workspace.path` is gone, so the plugin reads
`environments.mainDirectory(defaultEnvironmentId)` for each workspace's default environment;
older DSH versions still fall back to `Workspace.path`. Both shapes have regression tests,
and a missing environment record never turns `undefined` into a directory.

**Off by default** (two sections on the plugin's configuration area) has two dimensions:

- **Servers off by default**: checking a server makes all of its tools invisible by default in
  every workspace. The list is derived from the live tool set, so **every** mounted server
  appears (including system-mounted ones) — ideal for `rea`-sized servers;
- **Plugin tools off by default**: the per-tool dimension, listing **only plugin-added** non-MCP
  tools. DSH's own built-ins are never listed and stay on. MCP tools can also be switched off
  one by one (turning off a whole server is usually cheaper).

Both are only *defaults*: checking a tool in the workspace panel enables it **for that
workspace only** (written to that workspace's `enabled` exception list). A server that is off
by default can also be injected / called temporarily from the right-sidebar **MCP manager**.
Saving applies immediately to all open sessions.

How the origin is decided: besides `mcp__*`, the plugin scans the modules shipped under
**the DSH installation** (`@deepseek-ai/*` packages, `defineTool({ name })` /
`ctx.tools.register({ name })`, including constant and Config-default indirection). Names in
that set count as DSH built-ins; when the installation cannot be scanned it falls back to a
bundled seed list (0.2.2-rc.5). A new official tool added by a DSH upgrade may temporarily
show up under "plugin tools" (harmless) — never the other way round.

Persistence: **`<DSH home>/mcp-compat.json`** (default `~/.dsh/mcp-compat.json`), shaped like:

```json
{
  "defaultOffServers": ["rea"],
  "defaultOffTools": ["mcp_reconnect"],
  "workspaceTools": [
    { "path": "<workspace root>", "disabled": ["mcp__ue__play"], "enabled": ["mcp__rea__open_binary", "web_search"] }
  ]
}
```

This is a **user preference** ("I don't want these tools in this workspace"), so nothing is
written into your project directory and no git changes appear. It deliberately does not use
DSH's settings service (0.2.x only has describe/update — no `register` — so pushing runtime
state there silently loses it), and it survives uninstall/reinstall. A corrupt file falls
back field by field (`normalizeStore` is unit-tested).

Known boundaries:

- the panel only lists tools that are **currently registered** — an offline server's tools
  disappear from the list (its saved disabled entries stay in the store and apply again once
  it reconnects);
- a disabled plugin tool **stays listed** (the plugin remembers the last tool set it saw), so
  you can always check it back on;
- **plugin tools need at least one live session** to be listed (the tool set belongs to the
  session's preset scope; sessions in this workspace are preferred, otherwise any live session
  is used; with no live session at all the panel asks you to open one first);
- DSH's own built-ins are not listed and cannot be switched off: even if an old config still
  names one, it is ignored (`read` / `pwsh` / `exit_plan_mode` etc. remain available);
- A hidden MCP server (all of its tools are hidden by default-off / this workspace's disabled
  list / cross-workspace isolation, and no tool of it is injected into this session) disappears
  from the system prompt: the `system-prompt/assemble` waterfall removes its name from the
  official `dsh-mcp-resources` `MCP resource servers` list and blanks the official
  `dsh-mcp-client` `mcp:<server>` instructions section. The server stays mounted; enabling or
  injecting it makes the name reappear on the next assembly. `tools.restrict` itself cannot
  retract usage instructions other plugins inject into the system prompt. Under a PTC session
  the "all tools hidden" check goes through `tools.getRegistration` (see the PTC compatibility
  section); an enabled server with any visible tool is not hidden.

### Right-sidebar "MCP manager": temporary injection and manual calls

The workspace setting decides **what stays visible**; hidden tools move into the
**MCP manager** panel in the right sidebar (the "MCP manager" card on the sidebar start
page, or an existing right-sidebar tab). The panel lists only the MCP tools **hidden in the
current workspace**, grouped by server, and offers two modes. Groups are derived from the
`mcp__<server>__` prefix, so **servers mounted by the system** (e.g. `rea`, off by default)
also appear here: inject them into the current session, or call them directly and write only
the result into the chat. Plugin tools (non-MCP) do not appear here — they are managed in the
workspace panel.

**Server groups start collapsed** (showing only the server name, level badge, and tool count);
click a server name to expand or collapse it. The toolbar's "Expand all / Collapse all"
toggles every group, and searching expands matching servers automatically.

| Mode | Behaviour | Does the tool enter the context? |
|---|---|---|
| **Inject** | Adds the tool to **this session's** visible set (**persisted** in `mcp-compat.json` under `sessionTools`, restored after a DSH restart; entries for deleted sessions are harmless and capped at 200) | yes (this session only) |
| **Call** | **Fill in the generated parameter form** (form mode by default, JSON mode on demand) → **review the result preview** → "Send to session" goes through `agent.followup()` (queues into the inbox next-turn and wakes the driver), exactly like you sent a message | **no** — the tool never becomes visible, only its result lands in the chat |

How "Call" works:

- **No hand-written JSON**: the panel builds a form from the tool's `parameters` schema —
  `enum` → select, `boolean` → checkbox, `number`/`integer` → number input,
  `array`/`object` → monospace textarea with JSON validation, everything else → text
  input. Required fields carry `*`, invalid values turn red inline, and each field's
  description is shown underneath. Click "JSON mode" to hand-write JSON; both modes
  round-trip into each other.
- **Two phases: preview first, send second.** "Call" only executes the tool and shows the
  **exact text that would be written** (arguments and result, errors flagged); click
  "Send to session" to commit, or "Discard" to leave no trace. Trying arguments never
  pollutes the session history.
- execution runs **without an agent** (standalone service call), so it does not hit the
  per-agent `tools.restrict` — a workspace-hidden tool is exactly the one the model must
  not see, and an agent-scoped call would be refused by our own restriction; in a PTC session
  this path relies on the unscoped default root still being native (as in the official desktop
  0.4.1), since an unscoped PTC root offers no directly callable `mcp__*` entry for
  `ctx.tools.execute` and manual calls fail;
- the result is rendered with the `dsh-mcp-compat.callTemplate` template
  (`{server}` / `{tool}` / `{args}` / `{result}`); the default looks like:

  ```text
  【MCP 手动调用】{server} / {tool}

  **参数**
  ```json
  {args}
  ```

  **结果**
  {result}
  ```

- only tools that are **currently hidden** in this workspace may be called (visible ones
  need no detour), and only `mcp__*` names are accepted;
- sending only **appends a user message**; it does not make the model continue. The model
  sees it on the next step/turn — which keeps "manual call" from unexpectedly starting a
  whole agent turn when all you wanted was the result.

In one sentence, the three tiers are: **checked in the workspace = always visible (for the
agent); "Inject" in the panel = visible for this session only; "Call" in the panel = never
visible, only the call result is written into the chat.**

Config file changes (`fs.watch`) or
new sessions (`session/created`) trigger a rescan. Rescans are **incremental**: servers
whose configuration did not change keep their live connection, and only added / removed /
changed servers are rebuilt (`/mcp-reconnect` is the only full rebuild). A full rebuild
unregisters every `mcp__*` tool before re-registering it, so a running session can see
**no MCP tools at all** during that window; repeatedly restarting stdio children also
leaves orphan processes behind on Windows. If a stdio server declares an
absolute command path that does not exist, the plugin logs one clear diagnostic
and skips it instead of handing it to the MCP client's reconnect loop.

### Windows: bare commands (npm's `.cmd` shims)

A global npm install only produces `<name>` (an extension-less shell script),
`<name>.cmd` and `<name>.ps1` — **never an `.exe`**. Node's `spawn(shell: false)`
can neither find a `.cmd` by bare name (`ENOENT`) nor execute one directly
(`EINVAL`), so `command = "codegraph"` / `"npx"` silently fails to mount in DSH
(Claude Code / Codex / opencode work because they wrap it in `cmd` themselves).

The plugin now resolves the command through the Windows lookup order
(`PATH` × `PATHEXT`) before mounting and wraps it in `cmd /c` **only when it
resolves to `.cmd` / `.bat`**; a `.exe` / `.com` hit or an explicit path is left
untouched, avoiding an extra `cmd.exe` layer and quoting risks. Bare commands
therefore work as written — no manual `cmd /c` needed.

### Setting: choose which config sources to scan

Open **Plugins → the dsh-mcp-compat bundle page**: the configuration area sits between the
bundle's description (README) and its component list (the official `plugins.bundle.config`
slot, keyed by the bundle package name). There you can tick which **project-level**
config-source families to scan (all enabled by default): Claude (`.mcp.json`), Cursor
(`.cursor/mcp.json`), opencode, Codex (`.codex/config.toml`). Tick only the ones you use
(e.g. just Claude) to stop scanning everything. Saving re-mounts immediately with the new
selection.

The same area also has two **off-by-default** sections:

- **默认关闭的服务器 (servers off by default)**: **user-level** servers only — the official
  `mcp-manager` server list (disabled / disconnected included) plus system-mounted servers.
  Ticking a server makes all of its tools invisible in every workspace by default; typical use
  is `rea`, which registers a hundred-odd tools. **Project-level** servers are not listed here;
  manage them per workspace via right-click workspace → "MCP tools…";
- **默认关闭的插件工具 (plugin tools off by default)**: the per-tool dimension, listing **only
  plugin-added** non-MCP tools. DSH's own built-ins are never listed and stay on, so everything
  here comes from plugins you installed.

Saving applies immediately to all open sessions; tools can be checked back per workspace in
the workspace panel, or injected / called from the right-sidebar MCP manager. The plugin-tool
list comes from live sessions' tool sets — open a session first if it is empty.

When WSL is detected, the configuration area also shows two WSL toggles (both on by default):

- **启用 WSL 兼容 (WSL compatibility)**: turn it off to disable the tunnel /
  URL-rewrite fallback entirely; servers are then connected as-configured.
- **自动配置宿主机转发 (Auto-configure host forwarding)**: when a host loopback
  port is unreachable (e.g. JetBrains listening only on `127.0.0.1`), it
  automatically runs `netsh interface portproxy` (port forwarding — **bound only
  to the host's vEthernet IP, never to `0.0.0.0` / `127.0.0.1`**) plus a firewall
  allow rule (source limited to the WSL subnet) as administrator — the first
  time shows one Windows UAC prompt; approve it. Each port is only tried once
  per session to avoid repeated prompts. The "立即配置宿主机转发" button in the
  card runs it immediately for every currently-active port. The "释放并清除转发"
  button (and **automatic on normal DSH shutdown**) deletes the rules the plugin
  created, handing the ports back to host services (e.g. UE).

The plugin only tracks and releases rules **it created**; manually added
`netsh` rules are never deleted. If an old `listenaddress=0.0.0.0` forwarding is
detected (the very thing that blocks a host service from re-binding its port —
the UE port-8000 incident), the log shows a one-time hint: delete it and the
plugin will rebuild it bound to the host vEthernet IP and track it for release.

> The official `@deepseek-ai/dsh-mcp-client` currently supports stdio and
> Streamable HTTP, not legacy SSE. Explicit `type: "sse"` entries are skipped so
> a later supported configuration with the same name can take over.

## WSL host compatibility

Under **WSL2** (default NAT networking), `localhost` / `127.0.0.1` inside WSL
point at the WSL instance itself, so MCP services running on the Windows host
(e.g. UE's MCP, JetBrains IDE MCP) are unreachable. The plugin detects WSL
automatically; when a Streamable HTTP server **fails to connect** (the watchdog
sees its tools vanish, or a manual reconnect is triggered), it applies one of
two compatibility modes:

1. **URL rewrite (preferred — least invasive)**: rewrites the loopback host to
   the **Windows host IP** and connects directly. It does not occupy any WSL
   port and does not spawn `wslrelay`, so a host service can still grab its own
   port when it restarts. Log:
   `WSL 兼容：连接 localhost 失败，启用宿主机 IP 改写: …`.
2. **Same-port transparent TCP tunnel (only when the service insists on a local
   Host header)**: when the MCP handshake probe returns **HTTP 403** (e.g.
   JetBrains IDE MCP only accepts `Host: 127.0.0.1`), the plugin automatically
   escalates to a tunnel: it listens on the same loopback port inside WSL as the
   original URL and pipes bytes verbatim to the host IP on that port, keeping
   the `Host` header `127.0.0.1`. Log:

   ```
   WSL 兼容：宿主机服务只认本机 Host（HTTP 403），升级为同端口透明隧道
   WSL 兼容：启动同端口透明隧道 127.0.0.1 64342 -> 192.168.160.1:64342（保持原始 Host 头）
   ```

The fallback only kicks in after a failure: connections that already work via
localhost (WSL1 / mirrored networking) are untouched. Once enabled, later
auto-reconnects and full rebuilds keep the mode — no flipping back and forth.

Host IP resolution priority: the `WSL_HOST_IP` environment variable (most
reliable — set it manually if needed) → the `nameserver` in `/etc/resolv.conf`
→ the default gateway in `/proc/net/route`. The settings page ("MCP 兼容" card)
shows the current WSL state: whether WSL was detected, the host IP, and which
servers are using which compatibility mode.

### Still failing?

The plugin logs a one-time diagnostic with **TCP probe + MCP handshake HTTP
status** (e.g. `TCP 可达` / `TCP 超时`, `握手: HTTP 403`). Common causes and fixes:

> With "Auto-configure host forwarding" on, the plugin first inspects the host
> listeners and tries to set up the forwarding itself (one UAC prompt); if it
> still fails the log shows `转发: failed` — then do it manually below.

1. **The service only listens on the Windows loopback (127.0.0.1)**: e.g. the
   official JetBrains IDE MCP Server, and many UE MCP plugins, bind only
   127.0.0.1. The host port must be reachable from WSL. **Important: the
   portproxy listen address must be the host's vEthernet IP (e.g.
   192.168.160.1), NOT `0.0.0.0`** — otherwise the same-port host service (e.g.
   UE's MCP) fails to bind when it restarts and can never be reached again.
   Manual steps (admin PowerShell, `<hostIp>` = the vEthernet address such as
   `192.168.160.1`):
   - Port forwarding (bind only the host vEthernet IP):
     `netsh interface portproxy add v4tov4 listenaddress=<hostIp> listenport=<port> connectaddress=127.0.0.1 connectport=<port>`
   - Firewall allow rule (source limited to the WSL subnet):
     `netsh advfirewall firewall add rule name="wsl-mcp-<port>" dir=in action=allow protocol=TCP localport=<port> remoteip=192.168.160.0/20`
   - Verify with `netsh interface portproxy show all`; update after the service
     restarts with a new port. If a rule was previously added with
     `listenaddress=0.0.0.0` and is blocking the host service, delete it:
     `netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=<port>`
   - Or WSL mirrored networking: add `[wsl2]` + `networkingMode=mirrored` to
     `%UserProfile%\.wslconfig`, then `wsl --shutdown`. localhost then reaches
     Windows loopback services directly (some environments have known mirrored
     networking issues).
   - Or bind the service to all interfaces / `0.0.0.0` (if available).
2. **Stale port**: some services (e.g. JetBrains MCP) may pick a new port on
   each start. Verify the service's current port matches the config file; if
   not, restart the service or run `/mcp-reconnect` to re-read the config.
3. **Handshake HTTP 403**: the service only accepts local Host headers (typical
   JetBrains) — the plugin auto-escalates to `同端口透明隧道`; if 403 persists
   after the tunnel is up, the forwarding rule is missing or the service is not
   running.

## Reconnection

The official client ships its own auto-reconnect (starts at 0.5s, exponential
backoff capped at 30s, max 10 attempts), but **after too many consecutive
failures it gives up**: it unregisters that server's tools and stops, logging
`giving up after N consecutive failed reconnect attempts …`. After that the only
recovery was reloading the plugin or restarting the Host. `dsh-mcp-compat` adds
two layers on top:

1. **Auto-reconnect watchdog**: every 15s it checks the mounted servers; if a
   server's tools vanish from the registry (meaning the official reconnect gave
   up), it **reconnects only that down server** (leaving healthy mounts alone),
   retrying with exponential backoff (15s → 30s → 60s → … → capped at 10 min).
   **After more than 10 consecutive failed attempts it stops automatically**
   (logs `已停止自动重连…`, no more log spam) and waits for you to start the
   service (UE, Rider, …) and pull it up manually; the counter resets once the
   server recovers.
2. **Manual reconnect**, either way (a manual reconnect resets the watchdog
   failure counter, granting up to 10 fresh auto-retries):
   - **Slash command `/mcp-reconnect`** in the chat input box: executes directly
     without going through the model, with the result shown inline.
     `/mcp-reconnect` reconnects all (re-reads config); `/mcp-reconnect <name>`
     (e.g. `/mcp-reconnect unreal`) reconnects only that one server.
   - **Model tool `mcp_reconnect`**: ask the model in any session to force a
     reconnect — it re-reads the config and rebuilds (all or a named) server
     connections immediately. Also clears the "gave up" terminal state.

For example, say "reconnect the UE MCP" to make the model call `mcp_reconnect`,
or type `/mcp-reconnect unreal` directly in the input box.

## License

[MITNC-1.0](../LICENSE)


Every server card header also has an **"Inject all / Clear all"** switch: one click injects
every MCP tool of that server (e.g. all of `yzl-dashboard`) into the current session.

### Shortcut cards (fixed + dynamic arguments)

Some tools you call daily but change one or two arguments each time. Click "New card" on a
tool in the panel:

- each argument is either **fixed** (baked into the card) or **dynamic** (filled when you run it);
- numeric dynamic arguments can be marked **integer** and given a **min / max** — with both set
  the card renders a **slider**;
- cards are **workspace-scoped**: they only appear in sessions of the workspace that created them;
- click a card → tweak the dynamic arguments → Run → **review the result** → "Send to session".

The arguments of your last call are cached (store `lastArgs`) and pre-fill both the create-card
form and the call form. Cards live in `mcp-compat.json` under `shortcuts` (up to 100).

### Output templates (generated by AI)

MCP results are a wall of JSON. Once a card exists you can give it an **output template**:

1. Run the card once so the result is cached (`lastResults`);
2. Click **"Generate with AI"** — the plugin hands the raw result to the current session's
   model and asks for a Mustache template;
3. Edit it if needed, then "Save template" (persisted on the card);
4. From then on the card renders its preview / sent text through the template.

Supported syntax (data-only, never evaluated):

| Syntax | Meaning |
|---|---|
| `{{path.to.field}}` | deep field |
| `{{#each items}} … {{/each}}` | iterate; inside, `{{.}}` is the item, `{{@index}}` its index |
| `{{#if field}} … {{else}} … {{/if}}` | conditional |
| `{{^if field}} … {{/if}}` | inverted (empty-array fallback) |
| `{{! comment }}` | comment |

An empty template (or a render failure) falls back to the default `【MCP 手动调用】…` text.

Each card also has an **output mode** (default "Auto"):

| Mode | Behaviour |
|---|---|
| Auto | JSON result → template; **non-JSON → the raw result only** (e.g. `get_wps_content`'s single "saved to: …" line) |
| Always template | Always render through the template (`{{text}}` gives the raw text for non-JSON) |
| Result only | Ignore arguments and template; write the raw result into the chat |

> Tools without arguments (e.g. `list_projects`) can be pinned too — just run the card.

### Troubleshooting: sessions broken by 0.12.0 ~ 0.12.4

Those versions implemented "Send to session" as `session.append('user/message', …)`
**without an `id`**. On restore DSH runs `adoptSessionEvent`, which requires a non-empty
`id`, so the whole session fails to load (it looks "destroyed"). Since 0.12.5 the panel
uses `agent.followup()` with a `msg_<uuid>` id, so this can no longer happen.

If you still have a session written by an older build, the bundled script adds the
missing ids (it backs up first; `--dry-run` only reports):

```powershell
cd dsh-mcp-compat
node scripts/repair-session-ids.cjs --dry-run
node scripts/repair-session-ids.cjs
```

It scans `<DSH_HOME>/sessions/**/*.jsonl.zstd` and only patches `user/message` events
that lack an `id` (every other byte is preserved), then drops the matching projection
cache. Restart DSH afterwards.
