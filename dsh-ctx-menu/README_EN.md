# dsh-ctx-menu — right-click extras built on the official unified menu

Recent DSH ships a **unified context menu** (`@deepseek-ai/dsh-client-ui-context-menu`). The shell already binds it to
session rows, file rows, changed-file cards, the file tree, images and more, and exposes a **contribution** API:

```js
ctx.contextMenus.register({ id, target: 'file', order, resolve: async (value, signal) => actions })
```

This plugin draws no menu and hijacks no contextmenu event. It only adds the three actions the official `file` menu lacks
(`order: 300`, after the official providers).

## What it does

The official `file` menu already offers: open in sidebar, open in floating pane, reveal location, open with the default app,
copy path, save as / download / copy image. This plugin adds:

| Action | Notes |
| --- | --- |
| **Open with ▸** | The full list of OS-associated apps (the official menu only offers the default one); the default app is listed first and marked “(default)” |
| **Copy relative path** | Relative to the **current session working directory**, forward slashes; a path outside the workspace falls back to a forward-slash absolute path; disabled when the directory is unknown |
| **Copy file contents** | Text body via paged reads (2 MiB cap); binary files are reported instead of copied blindly |

Sidebar session/workspace rows no longer need this plugin — the official unified menu already handles them (v0.3.0 removed
the earlier row takeover).

## Why a little code is still needed

The shell owns the **menu** and binds right-click on most surfaces — but inside `deliverables` only the *presented file
card* receives `getTriggerProps`. The rows of the **“N files edited” card** and the review-page file rows have **no target
bound at all**, so right-clicking them does nothing.

The plugin therefore installs a very thin bridge on exactly those surfaces: resolve `{ sessionId, path }` and call the
official `contextMenus.open(target, { x, y })`. Menu contents, rendering, keyboard navigation, dismissal and failure
toasts stay entirely with the shell. Surfaces the shell already binds (presented cards, message chips, file tree, tool
cards …) are never touched.

The stack is **self-healing**: `scripts/check.mjs` asserts that `contextMenuProps: getTriggerProps(` is still absent
around `data-changed-files`; when upstream binds it, the sentinel fails and tells us to delete the bridge.

## Install

```bash
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-ctx-menu"
```

Restart DSH afterwards. Remove with:

```bash
dsh plugin --profile web remove dsh-ctx-menu
```

## Dependencies

- **Official unified menu** (hard): the client service `contextMenus`. When it is missing the plugin logs one line and does
  nothing — no errors, no effect on other plugins.
- Everything else uses DSH's own client remote services — **no host routes and no third-party plugins**:
  `remote:workspaceFiles.stat/read` (absolute path, text; property access `ctx.remote.workspaceFiles` is unchanged),
  `remote:desktopFiles.applications/open` (associations and launching; since DSH `0.4.0-alpha.1` the official
  `open-in-app` moved here, while the legacy `remote.session.workspacePathApplications/openWorkspacePath` is kept
  only as a client fallback), `sessions` (working directory, preferring the projected `workingDirectory` and falling
  back to `cwd`) and optionally `locale`.

## How it works

1. The client half declares `inject = ['contextMenus', 'slots', 'remote']` and registers one `file` target contribution
   (`id: dsh-ctx-menu.file`, `order: 300`). On each right-click the shell calls `resolve(target, signal)`; we return action
   descriptors and the shell owns rendering, keyboard navigation, dismissal and failure toasts.
2. `resolve` first resolves the absolute path (`workspaceFiles.stat` → `absolutePath`, else `session cwd + relative path`),
   then the associated apps and the working directory. Anything unavailable is hidden or disabled — never guessed.
3. Actions follow the official contract: `run()` returns a promise, a throw shows `failureLabel`, and success feedback goes
   through `contextMenus.notify()`.
4. The DOM surfaces that carry these actions are bound by the shell (deliverables / chat / sidebar-files / tool / reference …),
   so the actions appear on message file chips, changed-file rows, delivered-file cards and the file tree.

## Performance (why it adds no extra stall)

The shell's `MenuRegistry` gives **each provider** a `resolutionTimeoutMs` budget (default **1000 ms**) and aborts a
provider that misses it; the menu opens only after every provider settles. This plugin's own path resolution,
association enumeration (`desktopFiles.applications`, slow on Windows) and text reading can all hit RPC, so all three
must stay off that critical path too.

This plugin therefore keeps its own share off the critical path:

1. **absolute-path fast path** — changed-file rows already carry an absolute path, so no `stat` RPC;
2. **associations cached per extension for 5 minutes**, with in-flight dedupe (enumeration goes through `desktopFiles.applications` once);
3. **relative-path resolution cached for 30 s**;
4. **350 ms hard budget** — if the enumeration is not back by then, only the copy actions are contributed; the fetch keeps
   running in the background and warms the cache, so the submenu appears on the next open.

## Development

```bash
node scripts/check.mjs          # sentinel: reads the shipped official src/, checks unified-menu contract, desktopFiles Remote and DOM bindings
node --test "test/*.test.mjs"   # 30 tests: registration shape, action list/order, execution effects, path/paged reading, old/new Remote fallback
```

`scripts/check.mjs` is an **upgrade sentinel**: if DSH renames the service, changes the registration shape, drops the
desktopFiles Remote, or starts binding context menus on changed-file / review rows, it fails first instead of letting
the plugin die silently. Since DSH `0.4.0-alpha.1` the client `lib/client.js` is minified into very long lines, which
made literal matching against `lib` report false alarms; v0.3.3 therefore verifies the contract against the `src/`
sources shipped by the same official packages. The asar path is hardcoded; pass
`--asar <path>` on another machine.

## Limitations

- **Requires a DSH version that ships the unified menu** (`dsh-client-ui-context-menu`). Without the `contextMenus` service the
  plugin does nothing — use the 0.2.x line (own menu + host routes) on older builds.
- “Copy file contents” is text-only: binary files are reported, and anything above 2 MiB is rejected (use the official
  “Save as…” for the whole file).
- The “Open with” list comes from OS associations (`remote:desktopFiles.applications`); in a plain browser / headless environment
  the action does not appear.

## License

[MITNC-1.0](../LICENSE)
