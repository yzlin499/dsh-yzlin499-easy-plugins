# dsh-drop-intake

> A drag-and-drop probe: see exactly what arrives when you drag from WeChat / QQ / Feishu /
> Unreal Editor and other external apps into DSH.

DSH's official drop intake understands exactly two payloads — operating-system files
(`dataTransfer.types` contains `Files`) and DSH's own internal image drag
(`application/x-dsh-file`). Everything else is handed back to the browser, and **nothing
anywhere shows what was actually received**.

So "drag a chat transcript in from another app" is pure guesswork until the intake rules
exist: does WeChat send `text/plain` or `text/html`? Does Feishu attach a proprietary MIME
type? Does Unreal Editor produce an asset path or nothing at all? Nobody knows.

This plugin is that **probe**: it installs a capture-phase drag listener on `document`,
pulls the `DataTransfer` the browser actually handed to DSH, and lists it in a panel in the
bottom-right corner, copyable as JSON with one click.

**See the facts first, then write the intake rules.** This is phase one.

## Install

```powershell
dsh plugin --profile web add "github:yzlin499/dsh-yzlin499-easy-plugins#path:/dsh-drop-intake"
```

**Restart DSH Web** (or refresh the page) afterwards; a small "Drop probe" chip appears in
the bottom-right corner.

Uninstall:

```powershell
dsh plugin --profile web remove dsh-drop-intake
```

## Usage

1. Click the **"Drop probe"** chip in the bottom-right corner — it turns accent-coloured,
   meaning armed.
2. Drag something into DSH from any app (a WeChat transcript, a QQ message, a Feishu
   document, an Unreal asset, a browser selection, an Explorer file…).
3. The panel lists everything the browser actually received:
   - **types** — the full `dataTransfer.types` (`Files` is highlighted)
   - **items** — per item: `kind` / `type`, the file name and size from `getAsFile()`, and
     whether `webkitGetAsEntry()` reports a file or a directory
   - **files** — the `dataTransfer.files` list
   - **string payloads** — the raw text of `text/plain`, `text/html`, `text/uri-list`,
     `DownloadURL`, and any custom MIME type (long values are truncated and annotated with
     their total length)
   - **target** — which element it landed on, whether that is inside the composer, plus
     `effectAllowed` / `dropEffect`
   - **raw JSON** — in a collapsible block, copyable as a whole
4. Click **"Copy JSON"** and paste the result back; the intake rules can be derived from it.

Click the chip again to disarm; DSH returns to its normal behaviour.

### Two switches

| Switch | Effect |
|---|---|
| **Armed** (click the chip) | While off, the plugin never interferes — it just sits on the page |
| **Intercept default** | On by default, it calls `preventDefault()`. Without it, dragging a link in navigates the whole Electron window away before the probe can show anything. Turn it off to observe without interfering |

The armed state is persisted in `localStorage` and survives a page refresh.

## How it works

```
document capture phase ──► probe (this plugin)
                             │  observes only, never stopPropagation
                             ▼
document bubble phase  ──► official installDocumentDropEvents
                             │  understands Files / application/x-dsh-file only
                             ▼
                          InputBar.intakeFiles ──► upload / attachments
```

- **The capture phase is the point**: a capture listener on `document` runs before the
  bubble listeners, so the probe sees the original payload before the official pipeline
  runs. It never calls `stopPropagation`, so the official pipeline still receives what it
  expects and file-drop behaviour is unchanged.
- **`over` and `drop` are recorded as separate phases** because the browser constrains them
  differently. During `dragenter` / `dragover` only `types` and item metadata are readable,
  and `getData()` returns an empty string in protected mode (specified behaviour, not a
  bug). Only the `drop` phase exposes the real string payloads.
- **Safety**: every piece of foreign content in the panel is written with `textContent`,
  never `innerHTML` — dropped HTML is untrusted data and is only ever displayed as text.
- **Reversible**: every listener, DOM node, and timer is torn down by the `ctx.effect`
  cleanup, so uninstalling the plugin leaves no trace on the page.

## Known limitations

- The probe can only see what the **browser** receives. If an OLE-based app such as Unreal
  Editor never turns its drag into a `DataTransfer` at all, the probe cannot see it either —
  which means that route does not work and needs a different approach (clipboard, file path,
  or an export on the Unreal side).
- Cross-integrity drags (for example from an elevated window to a non-elevated one) are
  blocked by Windows UIPI before the browser sees any event.
- Long string payloads are truncated in the preview (2000 characters by default), and the
  raw JSON shows the truncated version too — raise `DEFAULT_MAX_PREVIEW_CHARS` if you need
  the full text.

## Next

Once the probe has produced real payloads, the **intake rules** follow in later versions of
this same package:

- Rich text → Markdown inserted into the composer
- Images (`image/png` binary / data URI / web `<img>`) → image attachments
- Links (`text/uri-list`) → fetched content or an `@` reference
- Plain-text paths → restored as file attachments

## License

MIT
