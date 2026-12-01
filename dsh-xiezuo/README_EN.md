# dsh-xiezuo

> Read WPS 协作 (xiezuo) chat history into DSH through the DevTools protocol — read-only.

## Why this approach

"Drag a chat transcript from 协作 into DSH" was measured on three channels:

| Channel | Result |
|---|---|
| **Drag and drop** | ❌ Only Chromium-internal formats (`DragContext` / `DragImageBits` / `chromium/x-renderer-taint`), **not a single standard format**. The content is simply not there — DSH is not failing to accept it; 协作 never offers it |
| **Clipboard** | ⚠️ Depends on the app, and proprietary formats are only decodable by the originating app |
| **CDP** | ✅ 协作 is an Electron app started with `--remote-debugging-port=9333`, so the whole page DOM and Vuex store are directly readable |

So this plugin uses CDP: it connects to `http://127.0.0.1:9333`, finds the messages page target, and runs an extraction expression inside the page.

> The full evidence trail for the drag-and-drop dead end lives in [`dsh-drop-intake`](../dsh-drop-intake/README_EN.md) (browser probe + native OLE probe).

## Install

```powershell
dsh plugin --profile desktop add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-xiezuo"
```

**Restart DSH** afterwards.

Uninstall:

```powershell
dsh plugin --profile desktop remove dsh-xiezuo
```

## Prerequisite

协作 must be started **with the debugging port enabled**. If it is not on by default:

```powershell
# Option 1: command-line flag
& "E:\Program Files\xiezuo\xiezuo.exe" --remote-debugging-port=9333

# Option 2: environment variable (works for any Electron app)
$env:ELECTRON_EXTRA_LAUNCH_ARGS = "--remote-debugging-port=9333"
```

Verify the port is open:

```powershell
Invoke-RestMethod http://127.0.0.1:9333/json/version
```

A `Browser: Chrome/xxx` response means it is reachable.

To use a different port, set `DSH_XIEZUO_CDP_PORT`.

## Tools

### `xiezuo_messages`

Reads the **rendered** chat history of the current conversation.

| Parameter | Type | Description |
|---|---|---|
| `limit` | integer | Maximum number of messages (default 50, max 500); the last N are returned |
| `targetHint` | string | Page URL or title fragment used to locate the messages page among several windows (defaults to `#/messages`) |

Returns:

```json
{
  "ok": true,
  "source": "wps-xiezuo@127.0.0.1:9333",
  "chatId": "93666160",
  "count": 5,
  "messages": [
    {
      "cid": "d447994405d947a6a37279d9b4e0d242",
      "chatId": "93666160",
      "ts": 1796048510605,
      "time": "yesterday 22:33",
      "sender": "王浩轩",
      "senderUid": "100017061513",
      "text": "现在语音用的是他们的这个工具生成"
    }
  ]
}
```

### `xiezuo_chats`

Lists the **rendered** conversations in the left sidebar (name / time / last-message preview), so a caller can first decide which conversation to read.

### `xiezuo_status`

Checks whether the debugging port is reachable and lists the page targets. Use it first when 协作 is not running or was started without the port.

## How it works

```
DSH Host ──fetch /json──► 127.0.0.1:9333
         ◄──targets──────
         ──WebSocket───► messages page target
         ──Runtime.evaluate(extraction expression)──►
         ◄──JSON string─────────────────────────────
         ──normalizeMessages (dedupe / truncate)────► tool result
```

**Why the DOM rather than the Vuex store**: the store's `msg.msgOutlines` holds only the message **index** (`msgid` / `cid` / `ctime` / `seq` / `msgType` / `sender`); the body is not in it — bodies are assembled into the DOM at render time. The `.message-item` DOM carries all of it:

- `.display-name` — sender display name
- `.message-time-split[content]` — time divider ("yesterday 22:33")
- `.__dev_tips__` — debug info with `cid` / chat id / timestamp / uid
- `.message-body-content pre` — the body

So scraping the DOM returns exactly what the user sees.

`parseDevTips` is **the same function** on the Node side and inside the page (injected via `String()`), so both sides parse identically — a test asserts this.

## Safety boundaries

- **Loopback only**, read-only: no button clicks, no state changes, no messages sent.
- **Rendered messages only** — history beyond the virtual scroll window would require scrolling the list up, which v0.1.0 deliberately does not do (it would move the user's scroll position).
- Deduplication is required: the same message can appear both in the main list and in a reply preview, so entries are deduped by `cid`.

## Known limitations

- When 协作 is not running with the debugging port, all three tools return a clear error (`xiezuo_status` returns `reachable: false` instead of throwing).
- Multiple windows: use `targetHint` to pick one; the default prefers `#/messages`.
- Image and file messages yield only their placeholder text (e.g. `[图片]`); binaries are not downloaded.

## License

MIT
